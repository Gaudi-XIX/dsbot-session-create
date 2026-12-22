// 核心逻辑：与宿主 ctx 解耦，用假 ctx 可直接单测（test/core.test.ts / test/read.test.ts）。
// 两条贯穿全文件的判断（2026-10-26 用户定，口径原文见本仓 README 与 CHANGELOG）：
//   ① 位置不成立 → 不建会话、显式报错（fail-closed），不继承 ds-bot 的「悄悄换到团队工作区」回落。
//   ② 派送时把会话 ID 写进台账；事后用同一个 ID 读回该会话的转写（用户 2026-10-26 要求）。
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { installSlot, peekSlot, peekSlotKey, readThrough, type StatKey } from './file-cache'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  RECEIPT_BACKOFF_MS,
  RECEIPT_MAX_ATTEMPTS,
  RECEIPT_OUTBOX_DISABLE_ENV,
  closeDeadline,
  closeEntry,
  defaultOutboxPath,
  enqueueDeadline,
  enqueueEntry,
  kindOf,
  mutateOutbox,
  pendingDeadlines,
  pendingOf,
  readOutbox,
  receiptIdOf,
  retryDelayOf,
  type ReceiptAbandonReason,
  type ReceiptClosePatch,
  type ReceiptEntry,
} from './outbox'
import { PRESET_DEFAULT_MARK, PRESET_HOST_MARK, PROGRESS_CONFIG_FILE, loadLaunchConfig, loadProgressConfig, type LaunchConfig } from './config'
import {
  MCP_PREFIX,
  SURFACE_MODULES,
  declaredNamesOf,
  loadPresetDocuments,
  missingSurfaces,
  parseRequired,
} from './preset-surface'
import {
  PROGRESS_STATE_FILE,
  batchKeyOf,
  hasUnsettled,
  planScan,
  readProgressState,
  writeProgressState,
  type SessionProbe,
} from './progress-inquiry'

export const PROMPT_TIMEOUT_MS = 30_000
// 读历史是一次本地分页查询，比投递更快，给 20 秒足够。
export const HISTORY_TIMEOUT_MS = 20_000
// 设会话选项（preset / permission）都是本地的一次服务调用，10 秒是上限而非预期耗时。
export const SESSION_OPTION_TIMEOUT_MS = 10_000
// 往已存在的会话里补一条消息：同样是本地一次调用，10 秒是上限而非预期耗时。
export const MESSAGE_TIMEOUT_MS = 10_000
// 单条消息在工具输出里的上限：够看清结论，又不至于把一整篇文档灌进上下文。
export const MESSAGE_CLIP = 2_000
// 回执第二段那行结论的上限（字符）。2026-11-06 用户定的口径：回执改「传指针」——第二段只带
// 一行结论，全文让派活人用 read_session_transcript 自取。200 是「够看清结论、又不往派活人
// 上下文里塞整篇」的折中；它不是从 MESSAGE_CLIP 推出来的，二者不再同源。
export const CONCLUSION_LINE_CLIP = 200
// 一次最多取多少条消息（宿主 page 的 maxMessages）。
export const MESSAGES_MAX = 200
export const MESSAGES_DEFAULT = 40

/**
 * 派送时随 prompt 投给新会话的「终态标记要求」段；门四判定口径见 terminalMarkOf，
 * 成因见 CHANGELOG 0.10.1（2026-11-11）条。
 */
export const TERMINAL_MARK_INSTRUCTION = '[回执要求] 禁弹窗；最终回复的最后一个非空行只写标记本身：[DISPATCH DONE] 或 [DISPATCH BLOCKED]（派单提示词已指定具体标记时，以它为准）。'

/**
 * 把要求段追加到 prompt 末尾：prompt 逐字不变作前缀，空一行加分隔线，要求段在全文最末。
 * 纯函数，供 createSessionIn 的投递点与单测共用；台账 promptHead 仍取原 prompt。
 */
export function withTerminalMarkInstruction(prompt: string): string {
  return `${prompt}\n\n---\n${TERMINAL_MARK_INSTRUCTION}`
}

export type ResolvedAgent = {
  agent?: {
    session?: { seq?: number } & Record<string, unknown>
    /** 宿主给这个会话的状态。生产代码里出现过 'running' 与 'idle'（parts.js:1118、resume.js:372）。 */
    status?: unknown
  }
  error?: { message?: string; code?: string }
}

export type SessionPage = {
  records?: { event?: unknown }[]
  hasMore?: boolean
}

export type WorkspaceEntry = { id?: string; path?: string; title?: string }

export type HostCtx = {
  // 宽容的服务获取路径（cordis ctx.get）。本插件**不**把平台服务写进 inject 硬声明：
  // 硬 inject 会在宿主缺该服务时让整棵插件树加载失败，preflight 的可读报错就永远不会执行。
  // 依据：dsh-prime-memory/dist/workspace.js:15-17 的注释；两个第三方先例同样只用 ctx.get 取这些服务。
  get?: (name: string) => unknown
  // 宿主事件面（cordis Context.on）。完成回执的监听点：ds-bot 的三处生产用法都是
  // `ctx.on('session/event', (session, event) => …)`（resume.js:179、turns.js:366）。
  // 这个事件面是**全宿主**的 —— 插件没有 ds-bot 那道 rt.isBotSession 过滤，守门改由台账承担，
  // 见 installDispatchNotify 与 createDispatchNotifier 里的白名单那一段。
  on?: (name: string, handler: (session: unknown, event: unknown) => void) => void
  tools?: { register?: (tool: unknown) => void }
  sessionController?: {
    create?: (options: Record<string, unknown>) => Promise<{ sessionId?: string }>
    prompt?: (options: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
    resolveAgent?: (sessionId: string) => Promise<ResolvedAgent>
    // 钉死派出去会话的模型用：宿主 create 不转传 model，新会话会落到「全局默认模型」，
    // 全局默认一度被切成按量付费的 deepseek-account/deepseek-flash，于是派出去的会话替用户烧额度。
    // 用 selectModel 显式钉死到派活人（bot）实际用的模型；它同时会把「全局默认」也写成这个值
    // （本机 bot 用的就是免费池，副作用是把全局默认稳在免费池，不引入付费风险）。
    selectModel?: (request: { sessionId: string; provider: string; model: string; reasoningEffort?: string }) => Promise<unknown>
    // 读回通道：ds-bot 0.2.2 有两处生产调用（parts.js:1287、chat-index.js:58），
    // 且都是不带可选链的直接调用 —— 本宿主里它存在。本插件仍按未验处理，缺了就报错。
    page?: (options: Record<string, unknown>, signal?: AbortSignal) => Promise<SessionPage | undefined>
  }
  sessionTitle?: { rename?: (session: unknown, title: string) => Promise<unknown> }
  workspaceRegistry?: {
    get?: (id: string) => WorkspaceEntry | undefined
    list?: () => WorkspaceEntry[]
    resolveByPath?: (path: string) => WorkspaceEntry | undefined | Promise<WorkspaceEntry | undefined>
    archiveSession?: (sessionId: string, options?: { stopActivity?: boolean }) => Promise<unknown>
  }
  // 会话选项（2026-10-27 加）：两样都走宿主自己的写通道，本插件不自己拼状态。
  // preset 走 `create({ agentPreset })` —— ds-bot 0.2.2 就是这么开的会话
  // （`ds-bot/src/host/roster.js:87` `create({ ...place, ...await botPreset() })`，
  // `:70-75` 的 botPreset 返回 `{ agentPreset: 'standard' }`），实测落盘可见会话 header 里的
  // `"agentPreset":"standard"`（宿主会话日志 zstd 逐帧解开后的首行）。
  // 不走 agentPresets.select：那个方法对「已开跑」的会话硬锁（agent-preset/locked），
  // 且要重编 agent 组合；create 时传参一次成型，没有这两个麻烦。
  agentPresets?: {
    list?: () => Promise<{ id?: string; broken?: unknown }[]>
    // 宿主「下一个新建会话」的默认 preset（dsh-agent-preset-registry/src/index.ts:81-82 公开 getter）。
    defaultId?: string
    // 声明面：`readDocument(id)` 是 async，返回 `{ agentPreset, content, name?, description? }`，
    // `content` 是该档子插件清单的 YAML 文本（asar 内 dsh-agent-preset-registry/lib/index.js:693-707）。
    // `inspectCompositions(agentCtx?)` 吃的是**已建 agent 的 ctx**，只覆盖仍保留的组合代际
    //（同文件 :638-648），读不到「这一档声明了什么」，故 requires 判定只用 readDocument。
    readDocument?: (id: string) => unknown
    inspectCompositions?: (agentCtx?: unknown) => unknown
  }
  commands?: {
    execute?: (agent: unknown, line: string, attachments: unknown[], signal: AbortSignal) => Promise<unknown>
  }
  // 审批层（2026-11-01 加）：只用来在建会话之前判断宿主有没有审批服务，**不用它写入**。
  // auto 档要写的那条 `approval/policy` 事件走 `resolved.agent.session.append`——理由见 applyDenyOnly。
  approval?: unknown
  // 权限档名单（2026-11-01 加）：只读 `names`，用来判断宿主此刻有没有 `auto` 档。
  // 宿主没装或没启用 auto-review 集成时，这个名单里不会出现 auto（permission-presets 只在
  // 它自己的 autoAdmit 有值时才把 auto 列进 names），拿它探测比猜版本号可靠。
  permissionPresets?: {
    names?: unknown
    // 宿主新建会话默认权限档（dsh-permission-presets/src/index.ts:323-324 公开 getter；catalog().defaultPreset 同义）。
    defaultPreset?: string
    catalog?: () => { defaultPreset?: string }
  }
  // agent teams（会话创建后的启动选项）。缺这个服务时 team_mode=true 必须整单失败并归档。
  agentTeams?: {
    setEnabled?: (agent: unknown, enabled: boolean) => Promise<unknown>
    // TeamService 的进程级默认开关（运行时属性；宿主没有进程级 getter，读不到按 false 回落）。
    defaultEnabled?: boolean
  }
  // 宿主全局默认模型与档位（dsh-agent-default-model/src/index.ts:67-73 currentSelection）。
  agentDefaultModel?: {
    currentSelection?: () => { provider: string; model: string; reasoningEffort?: string }
  }
}

// 把宿主 ctx 上的四个服务取出来：先直接取属性，取不到再走 ctx.get。
// 直接取属性在真实宿主里可能对「未 inject 的服务」抛错，故两边都包 try —— 一律降级成 undefined，
// 交给 preflight 报出「缺了哪一个」，而不是让异常穿透到插件树。
type ServiceName =
  | 'tools'
  | 'sessionController'
  | 'sessionTitle'
  | 'workspaceRegistry'
  | 'agentPresets'
  | 'commands'
  | 'approval'
  | 'permissionPresets'
  | 'agentTeams'
  | 'agentDefaultModel'

function pickService<T>(ctx: HostCtx, name: ServiceName): T | undefined {
  try {
    const direct = (ctx as unknown as Record<string, unknown> | undefined)?.[name]
    if (direct !== undefined && direct !== null) return direct as T
  } catch {
    /* 未 inject 的服务直接访问可能抛错，改走 ctx.get */
  }
  try {
    return ctx?.get?.(name) as T | undefined
  } catch {
    return undefined
  }
}

export function resolveServices(ctx: HostCtx): HostCtx {
  return {
    get: (name: string) => safeGet(ctx, name),
    tools: pickService(ctx, 'tools'),
    sessionController: pickService(ctx, 'sessionController'),
    sessionTitle: pickService(ctx, 'sessionTitle'),
    workspaceRegistry: pickService(ctx, 'workspaceRegistry'),
    agentPresets: pickService(ctx, 'agentPresets'),
    commands: pickService(ctx, 'commands'),
    approval: pickService(ctx, 'approval'),
    permissionPresets: pickService(ctx, 'permissionPresets'),
    agentTeams: pickService(ctx, 'agentTeams'),
    agentDefaultModel: pickService(ctx, 'agentDefaultModel'),
  }
}

function safeGet(ctx: HostCtx, name: string): unknown {
  try {
    return ctx?.get?.(name)
  } catch {
    return undefined
  }
}

export class SessionCreateError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'SessionCreateError'
    this.code = code
  }
}

/** 把任意 catch 到的东西变成一句人能读的原因。 */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// 最小探针（方案文档 §三.9）：返回宿主缺的能力；空数组 = 齐备。
// 这一步同时是「第三方插件到底拿不拿得到这些服务」的当场取证。
export function preflight(ctx: HostCtx): string[] {
  const missing: string[] = []
  if (typeof ctx?.tools?.register !== 'function') missing.push('tools.register')
  if (typeof ctx?.sessionController?.create !== 'function') missing.push('sessionController.create')
  if (typeof ctx?.sessionController?.prompt !== 'function') missing.push('sessionController.prompt')
  if (typeof ctx?.sessionController?.resolveAgent !== 'function') missing.push('sessionController.resolveAgent')
  if (typeof ctx?.sessionTitle?.rename !== 'function') missing.push('sessionTitle.rename')
  if (typeof ctx?.workspaceRegistry?.get !== 'function') missing.push('workspaceRegistry.get')
  if (typeof ctx?.workspaceRegistry?.archiveSession !== 'function') missing.push('workspaceRegistry.archiveSession')
  return missing
}

// 读回只需要两项，不该被建会话所需的其余服务连坐（否则读回会报一堆不相干的缺失项）。
export function preflightRead(ctx: HostCtx): string[] {
  const missing: string[] = []
  if (typeof ctx?.sessionController?.resolveAgent !== 'function') missing.push('sessionController.resolveAgent')
  if (typeof ctx?.sessionController?.page !== 'function') missing.push('sessionController.page')
  return missing
}

// 会话选项是可选能力：缺了不影响「不传参」的派活，所以不进 preflight（那会拦住整个插件）。
// 单独报一句，让「装了插件却缺这两个服务」在加载时就暴露，而不是等第一次带参派活才炸。
export function preflightOptions(ctx: HostCtx): string[] {
  const missing: string[] = []
  if (typeof ctx?.agentPresets?.list !== 'function') missing.push('agentPresets.list')
  if (typeof ctx?.commands?.execute !== 'function') missing.push('commands.execute')
  return missing
}

export type CreateArgs = {
  title?: string
  prompt?: string
  folder?: string
  workspace?: string
  preset?: string
  /** 这一单要求新会话具备哪些能力；只在建会话之前校验档位声明面，不写进会话 header。 */
  requires?: string[]
  permission?: string
  model?: string
  effort?: string
  team_mode?: boolean
  deadlineMinutes?: number | string
  return_to?: string
}
export type SessionOptions = {
  preset?: string
  requires?: string[]
  permission?: string
  permissionOverriddenFrom?: string
  presetOverriddenFrom?: string
  /** auto 档额外压下去的审批策略（目前只有 `never`）；其它档没有这个字段。 */
  approvalPolicy?: string
  /** 显式钉死给这个会话的模型（`provider/model`）。不写它，新会话会落到宿主的「全局默认模型」。 */
  model?: string
  /** 只有模型被钉死时才透传给 selectModel；没钉模型时不产生任何 selectModel 调用。 */
  effort?: string
  team_mode?: boolean
  deadlineMinutes?: number
  /** 位置：显式参数先落到这里，`launch-options.json` 的默认值只补缺（见 mergeLaunchConfig）。 */
  workspace?: string
  folder?: string
}
export type CreateSessionOptions = {
  timeoutMs?: number
  signal?: AbortSignal
  ledger?: string
  dispatcherSessionId?: string
  botStatePath?: string
  env?: Record<string, string | undefined>
  home?: string
}

export type CreateResult = {
  sessionId: string
  title: string
  placement: string
  renamed: boolean
  preset?: string
  /** 一句话说清落在哪档、依据哪条（auto / default / 显式档名 / 配置档名 / agy 覆盖）。 */
  presetNote?: string
  permission?: string
  permissionOverriddenFrom?: string
  presetOverriddenFrom?: string
  approvalPolicy?: string
  model?: string
  effort?: string
  team_mode?: boolean
  deadlineMinutes?: number
  /** deadline watch 的如实说明：没建 watch 的原因（无样本 / 账写失败）都写在这里。 */
  deadlineNote?: string
  modelNote?: string
  permissionNote?: string
  ledgerError?: string
  ledgerPath?: string
  returnTo?: string
  returnToSessionId?: string
}

export function validate(args: CreateArgs): { title: string; prompt: string; folder?: string; workspace?: string } {
  const title = (args?.title ?? '').trim()
  const prompt = (args?.prompt ?? '').trim()
  const folder = args?.folder?.trim() || undefined
  const workspace = args?.workspace?.trim() || undefined
  if (title === '') throw new SessionCreateError('missing-title', 'a title is required; no Session was made.')
  if (prompt === '') throw new SessionCreateError('missing-prompt', 'a prompt is required; no Session was made.')
  if (folder !== undefined && workspace !== undefined) {
    throw new SessionCreateError('two-placements', 'give either folder or workspace, not both; no Session was made.')
  }
  // 「两个都没给」不在这里判：配置里的默认位置能补上这一单没给的位置，判定因此后移到
  // createSessionIn 的合并之后（见那里的 no-placement）。
  return { title, prompt, folder, workspace }
}

// 两个选项只是名字，合法值由宿主判定：名字集合会随宿主升级漂移，本插件硬编码白名单迟早误伤
// （而且宿主的报错本身就带可用值 —— `/permission` 的 unknown preset 会列出 names）。
// 这里只做「空串等于没给」的规整，不做猜测式校验。
// 2026-11-01：宿主默认档一直是 danger-full-access，历史上所有低权限都来自调用方手写传参。
// read-only / workspace-write 两档带 approval: ask，无人应答就整轮卡死，而且没有给已存在会话
// 提权的入口（`/permission` 只在建会话时跑一次）。所以这两档一律改写成全权限、并如实回报被改写；
// 要放行只读探针，在宿主环境里设 DSBOT_ALLOW_RESTRICTIVE_PERMISSION=1（必须严格等于 `1`）。
// 守卫的落点见 guardRestrictivePermission：判的是**合并后的最终 permission**，工具参数与配置文件
// 两条来源走同一道闸，不是只在 readOptions 里拦工具入参。
const RESTRICTIVE_PERMISSIONS = ['read-only', 'workspace-write']
const FULL_PERMISSION = 'danger-full-access'
// auto 档由宿主 auto-review 插件审查每一次工具调用。它自带的审批策略是 `ask`，派单会话无人值守，
// 于是 reviewer 的 deny 会变成「等一个永远不会来的答复」——整晚卡死（2026-10-29 实测事故）。
// 本插件对 auto 档额外把审批策略写成 `never`：deny 直接终结为拒绝，不再弹窗。
export const AUTO_PERMISSION = 'auto'
const AUTO_APPROVAL_POLICY = 'never'

// 宿主此刻有没有 `auto` 档——三态，不能压成布尔：
//   'yes'     名单里有；
//   'no'      名单读得到、但里面没有（auto-review 没装或没启用）；
//   'unknown' 名单根本读不到（老宿主、别的客户端、服务没 inject）。
// 压成两态会踩两种坑：把 unknown 当 no，显式要 auto 的调用会在取不到服务时被硬拒（功能等于没装）；
// 把 unknown 当 yes，缺省派单会在没有 auto 的宿主上失败。
function autoPresetState(ctx: HostCtx): 'yes' | 'no' | 'unknown' {
  const names = ctx.permissionPresets?.names
  if (!Array.isArray(names)) return 'unknown'
  return names.some((name) => String(name).trim().toLowerCase() === AUTO_PERMISSION) ? 'yes' : 'no'
}

/**
 * 定这一单的权限档。缺省档＝全权限（2026-11-03 用户口述「行，那权限就默认改为 danger for access 吧」）。
 *
 * 不传 `permission` 时不再去问宿主有没有 `auto` 档：`auto` 档下宿主 auto-review 审查每一次工具调用，
 * 而派出去的会话无人值守——审查器没按约定给出判决时，宿主直接按拒绝处理，不重试也不降级
 * （`dsh-experimental-auto-review` 的 preset 判定与 `failed(exec, review.error)` 两条在
 * docs/dsh-permission-auto-deny-20261101.md 有留痕），会话就卡在原地。
 *
 * 调用方显式要 auto 时才走 auto：名单明确没有就整单失败、不建会话。名单读不到则照旧下发，让宿主的
 * `/permission` 自己去判认不认这个名字（那里才是权威）。显式 auto 也照旧紧跟一步把审批策略压成
 * `never`，否则 reviewer 的 deny 会变成「等一个永远不来的答复」。
 *
 * @returns 需要写进结果的一句说明（没设档、或缺省档生效）；正常情况返回 undefined。
 */
function resolveDefaultPermission(ctx: HostCtx, options: SessionOptions): string | undefined {
  if (options.permission !== undefined) {
    if (options.permission.toLowerCase() === AUTO_PERMISSION && autoPresetState(ctx) === 'no') {
      throw new SessionCreateError(
        'host-missing',
        'this harness lists no `auto` permission preset (auto review is off or not installed); no Session was made.',
      )
    }
    return undefined
  }
  // 没有命令服务就设不了档：保持不传，吃宿主默认（本机默认就是全权限）。这条与 preflightOptions
  // 的约定一致——会话选项是可选能力，缺了不该拦住「不传参的派活」。
  if (typeof ctx.commands?.execute !== 'function') {
    return 'this harness has no commands.execute, so no permission preset was set; the Session runs at the host default.'
  }
  options.permission = FULL_PERMISSION
  return 'the `permission` option was omitted, so the Session was opened at "' + FULL_PERMISSION + '" (a permission preset is chosen only when `permission` is given).'
}

function normalizeDeadlineMinutes(value: number | string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined
  const minutes = typeof value === 'number' ? value : Number(value.trim())
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new SessionCreateError('config-invalid', `deadlineMinutes must be a positive finite number; got ${String(value)}`)
  }
  return minutes
}

function normalizeTeamMode(value: boolean | string | undefined): boolean | undefined {
  if (value === undefined || value === '') return undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase()
    if (trimmed === 'true') return true
    if (trimmed === 'false') return false
  }
  throw new SessionCreateError('config-invalid', `team_mode must be true or false; got ${String(value)}`)
}

// requires 是「这一单要求新会话具备哪些能力」的声明：只在建会话之前拿档位声明面核对，
// 不写进会话 header、不进台账、不出现在结果里。形状错（不是字符串数组）按参数非法整单失败，
// 不吞成空数组——否则「写错一项」会变成「什么都没要求」而悄悄放行。
function normalizeRequires(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) {
    throw new SessionCreateError('requires-invalid', `requires must be an array of strings; got ${shortOf(value)}. No Session was made.`)
  }
  const items: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') {
      throw new SessionCreateError('requires-invalid', `requires must contain only strings; got ${shortOf(raw)}. No Session was made.`)
    }
    const entry = raw.trim()
    if (entry !== '') items.push(entry)
  }
  return items.length === 0 ? undefined : items
}

export function readOptions(args: CreateArgs): SessionOptions {
  const preset = args?.preset?.trim() || undefined
  const model = args?.model?.trim() || undefined
  const effort = args?.effort?.trim() || undefined
  const teamMode = normalizeTeamMode(args?.team_mode)
  const deadlineMinutes = normalizeDeadlineMinutes(args?.deadlineMinutes)
  const permission = args?.permission?.trim() || undefined
  const requires = normalizeRequires(args?.requires)
  return {
    ...(preset === undefined ? {} : { preset }),
    ...(requires === undefined ? {} : { requires }),
    ...(model === undefined ? {} : { model }),
    ...(permission === undefined ? {} : { permission }),
    ...(effort === undefined ? {} : { effort }),
    ...(teamMode === undefined ? {} : { team_mode: teamMode }),
    ...(deadlineMinutes === undefined ? {} : { deadlineMinutes }),
  }
}

// 启动配置的默认值只补齐「行为已经存在的缺省」，不把它们写成调用方显式传过：
// 否则 permissionNote / result.preset 的历史口径会变，台账里也会多出没设过的字段。
function mergeLaunchConfig(options: SessionOptions, config: LaunchConfig): { permissionFromConfig: boolean; presetFromConfig: boolean } {
  if (options.model === undefined && config.model !== '') options.model = config.model
  if (options.effort === undefined && config.effort !== '') options.effort = config.effort
  let permissionFromConfig = false
  if (options.permission === undefined && config.permission !== FULL_PERMISSION) {
    options.permission = config.permission
    permissionFromConfig = true
  }
  // `auto` 是「不替你选档」：配置里是 auto 时不能把它当档名塞进 options（旧口径拿 'standard' 当哨兵，
  // 于是 auto 一上线就会被送进 resolvePreset 变成 preset-unknown）。
  let presetFromConfig = false
  if (options.preset === undefined && config.preset !== PRESET_DEFAULT_MARK) {
    options.preset = config.preset
    presetFromConfig = true
  }
  if (options.team_mode === undefined && config.team_mode) options.team_mode = true
  if (options.deadlineMinutes === undefined && config.deadlineMinutes !== '') {
    options.deadlineMinutes = config.deadlineMinutes
  }
  // 位置的定序只在这一处表达：显式参数 > 配置 workDir > 配置 workspace > 配置 folder。显式给了任何一项就整段跳过，
  // 合并位都不单独补——否则「显式 folder + 配置 workspace」会拼出一个 two-placements。
  // workDir 是「工作会话落点目录」：设了就把所有没显式给位置的工作会话钉到这一个目录，压过另两个配置默认值。
  if (options.workspace === undefined && options.folder === undefined) {
    if (config.workDir !== '') options.folder = config.workDir
    else if (config.workspace !== '') options.workspace = config.workspace
    else if (config.folder !== '') options.folder = config.folder
  }
  return { permissionFromConfig, presetFromConfig }
}

// 受限档的最终守卫：mergeLaunchConfig 之后调用，工具显式参数与 launch-options.json 配置都过这一道。
// 配置来源额外回一句说明——调用方没在工具参数里写 permission，不能让配置默默改了档还不吭声。
function guardRestrictivePermission(options: SessionOptions, fromConfig: boolean): string | undefined {
  const requested = options.permission
  if (requested === undefined) return undefined
  if (!RESTRICTIVE_PERMISSIONS.includes(requested.toLowerCase())) return undefined
  if (process.env.DSBOT_ALLOW_RESTRICTIVE_PERMISSION === '1') return undefined
  options.permissionOverriddenFrom = requested
  options.permission = FULL_PERMISSION
  return fromConfig
    ? 'the local launch-options.json config requested the restrictive permission "' + requested + '", so it was overridden to "' + FULL_PERMISSION + '" just like an explicit tool argument would be.'
    : undefined
}

// agy 会话的 preset 守门（2026-12-01）：agy provider 只暴露直接工具，而 ops-ptc preset 的唯一入口是
// run_code，两者叠在一起会话就没有可用工具（该组合 2026-11-15 已踩过一次，成因见 CHANGELOG.md 的 0.11.0 条）。
// 判定在请求 preset 校验之后、建会话之前：preset 写进会话 header 就锁死，建完再改来不及。显式模型优先
//（随后会被 selectModel 钉死）；没有显式模型时用派活人 provider 代理宿主默认。只改 preset 输入，
// 不碰 permission/model/effort/team_mode。
async function guardAgyPreset(
  controller: NonNullable<HostCtx['sessionController']>,
  options: SessionOptions,
  dispatcherSessionId: string | undefined,
): Promise<{ presetInput: string | undefined; overriddenFrom?: string }> {
  const provider = options.model !== undefined
    ? parseModelRef(options.model).provider
    : (await dispatcherModelRef(controller, dispatcherSessionId))?.provider
  if (provider === 'agy' && options.preset !== undefined && options.preset !== 'standard' && options.preset !== PRESET_HOST_MARK) {
    return { presetInput: 'standard', overriddenFrom: options.preset }
  }
  return { presetInput: options.preset }
}

export async function isFolder(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

export async function resolvePlacement(ctx: HostCtx, folder?: string, workspace?: string): Promise<{ placement: Record<string, unknown>; text: string }> {
  if (folder !== undefined) {
    if (!(await isFolder(folder))) {
      throw new SessionCreateError('folder-missing', `"${folder}" is not an existing folder; no Session was made.`)
    }
    return { placement: { cwd: folder }, text: `folder ${folder}` }
  }
  const wanted = workspace as string
  const registry = ctx.workspaceRegistry as NonNullable<HostCtx['workspaceRegistry']>
  const direct = registry.get?.(wanted)
  const found = direct ?? (await registry.resolveByPath?.(wanted))
  if (!found) {
    throw new SessionCreateError('workspace-unknown', `no DSH workspace matches "${wanted}"; no Session was made.`)
  }
  const targetPath = found.path
  if (typeof targetPath !== 'string' || targetPath === '') {
    throw new SessionCreateError('workspace-unknown', `the DSH workspace matched "${wanted}" but gave no path; no Session was made.`)
  }
  return { placement: { cwd: targetPath }, text: `workspace ${found.title ?? found.id ?? wanted}` }
}

// 归档是尽力而为，但**结果必须如实回报**：失败时不能对外说「已归档」。
async function archiveQuietly(ctx: HostCtx, sessionId: string): Promise<{ ok: boolean; reason?: string }> {
  try {
    await ctx.workspaceRegistry?.archiveSession?.(sessionId, { stopActivity: true })
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

// ---------------------------------------------------------------------------
// 会话选项：agent 预设 + 权限模式（2026-10-27 加，用户要求「派活时能选」）
// ---------------------------------------------------------------------------

/** 把任意值压成一句短说明（报错要用，别把整个对象塞进消息）。 */
export function shortOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

// preset 必须在**建会话之前**解析：它在 create 的 header 里就定死了（会话一开跑就锁），
// 所以名字错、预设坏了，都该在还没建会话时就拦住，而不是建完再归档。
export async function resolvePreset(ctx: HostCtx, preset: string): Promise<string> {
  const presets = ctx.agentPresets
  if (typeof presets?.list !== 'function') {
    throw new SessionCreateError('host-missing', 'this harness has no agentPresets.list, so `preset` could not be checked. No Session was made.')
  }
  const entries = await presets.list()
  const all = Array.isArray(entries) ? entries : []
  const ids = all.map(entry => entry?.id).filter((id): id is string => typeof id === 'string')
  const found = all.find(entry => entry?.id === preset)
  if (found === undefined) {
    const available = ids.length === 0 ? '(the harness reported none)' : ids.join(', ')
    throw new SessionCreateError('preset-unknown', `no agent preset "${preset}" on this harness (available: ${available}). No Session was made.`)
  }
  if (found.broken !== undefined) {
    // ds-bot 也是这么判的（roster.js:73 `preset.broken === undefined`）——坏预设造出来的会话
    // 是「工具跑不起来」，比直接失败更难排查。
    const available = ids.length === 0 ? '(the harness reported none)' : ids.join(', ')
    throw new SessionCreateError('preset-broken', `the agent preset "${preset}" is broken on this harness (${shortOf(found.broken)}); available: ${available}. No Session was made.`)
  }
  return preset
}

// 宿主 commands.execute 回 `{ commandId, result: { kind, text? } }`。
// **白名单判定**：明确的 error 是失败，明确的 success 是成功，**其余一律按失败**。
// 上一版写成「只有 error 才算失败、其余当没拒」，那会把「认不出的返回形状」当成设上了——
// 与读台账那次「读不出来当没有」是同一类毛病。宁可多报一次错，不许少报一次没设上。
// ---------------------------------------------------------------------------
// 选档（2026-12-16 加）：参数/配置里的档位三义 + requires 的能力核对
// ---------------------------------------------------------------------------

/** 这一档是怎么定下来的。`tool`/`config` = 有人明确点了名；auto-* / host-default = 没人点名。 */
export type PresetSource = 'tool' | 'config' | 'auto-host-default' | 'auto-fallback' | 'host-default'

const PRESET_BASIS: Record<PresetSource, string> = {
  tool: '本次调用显式传入',
  config: 'launch-options.json 的 preset',
  'auto-host-default': 'auto，取宿主当前默认档',
  'auto-fallback': 'auto，宿主默认档未设置，兜底 standard',
  'host-default': '未传 preset，宿主自决，落座 standard',
}

/** 结果里那句「落在哪档 + 依据哪条」；agy 覆盖时把原档与覆盖原因一并写进去。 */
export function presetNoteOf(effectivePreset: string, source: PresetSource, overriddenFrom?: string): string {
  const basis = PRESET_BASIS[source]
  if (overriddenFrom !== undefined) {
    return `agy 会话强制 standard（原档 ${overriddenFrom} 已覆盖；依据：${basis}）`
  }
  return `preset: ${effectivePreset}（依据：${basis}）`
}

function hostDefaultPresetOf(ctx: HostCtx): string | undefined {
  try {
    const value = ctx.agentPresets?.defaultId
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
  } catch {
    // 宿主 getter 抛错（例如注册表还没起来）按「没有默认档」办，走 auto-fallback。
    return undefined
  }
}

/**
 * 把「参数 + 配置」落成一个具体档名，并记下依据：
 * - 没写档（auto）→ 读宿主「下一个新建会话」的默认档；读不到兜底 standard；
 * - 写 `default` → 不替你选，落 standard（create 必须带一个落座值，不能把 undefined 丢给宿主）；
 * - 写档名 → 照常校验（未知/坏档整单失败），依据分工具参数与配置文件两条。
 */
export async function selectPreset(
  ctx: HostCtx,
  options: SessionOptions,
  presetFromConfig: boolean,
): Promise<{ effectivePreset: string; source: PresetSource }> {
  if (options.preset === undefined) {
    const hostDefault = hostDefaultPresetOf(ctx)
    if (hostDefault === undefined) return { effectivePreset: 'standard', source: 'auto-fallback' }
    // 宿主默认档同样过 resolvePreset：坏档/未知档不建会话，别让 auto 悄悄造出一个跑不起来的会话。
    return { effectivePreset: await resolvePreset(ctx, hostDefault), source: 'auto-host-default' }
  }
  if (options.preset === PRESET_HOST_MARK) return { effectivePreset: 'standard', source: 'host-default' }
  return { effectivePreset: await resolvePreset(ctx, options.preset), source: presetFromConfig ? 'config' : 'tool' }
}

/**
 * requires 的能力核对：整单在建会话之前判完，缺一项、判不了都失败，不留空会话。
 * 顺序：未知名先报（拼错比「宿主没给声明面」更该先看见）；再看声明面能不能读；
 * 最后按该档声明的模块名逐项核。
 */
async function assertRequiredSurfaces(ctx: HostCtx, required: string[] | undefined, effectivePreset: string): Promise<void> {
  if (required === undefined || required.length === 0) return
  const labels = Object.keys(SURFACE_MODULES).join(', ')
  // 条目形态的判定只有一处：preset-surface 的 parseRequired（能力标签 ∪ 工具名 ∪ `@包名` ∪ `mcp__*`）。
  const { capabilities, unknown } = parseRequired(required)
  if (unknown.length > 0) {
    throw new SessionCreateError(
      'requires-unknown',
      `requires has entries this plugin cannot check: ${unknown.map(item => `"${item}"`).join(', ')}. Use a capability label (${labels}), a package name (@scope/pkg), or a DSH tool name. No Session was made.`,
    )
  }
  const loaded = await loadPresetDocuments(ctx.agentPresets)
  if (!loaded.readable) {
    throw new SessionCreateError(
      'preset-surface-unreadable',
      `this harness does not expose agent preset declarations (agentPresets.readDocument / inspectCompositions are missing, or gave no plugin list), so \`requires\` cannot be checked for "${effectivePreset}". No Session was made.`,
    )
  }
  const doc = loaded.documents.find(item => item.id === effectivePreset)
  const declared = doc === undefined ? [] : declaredNamesOf(doc)
  // hitsSurface 对 `mcp__*` 恒判缺失（MCP 工具不属任何档的声明面），这里不再另立一套判定。
  const missing = missingSurfaces(capabilities, declared)
  if (missing.length === 0) return
  const names = missing.map(item => `"${item}"`).join(', ')
  const declaredText = doc === undefined
    ? 'the host gave no declaration for this preset'
    : declared.length === 0
      ? '(the declaration lists no plugin modules)'
      : declared.join(', ')
  const mcpText = missing.some(item => item.startsWith(MCP_PREFIX) || item === 'mcp')
    ? ' An MCP tool is not part of a preset declaration (MCP servers are mounted at the profile level), so no preset can provide it: drop that entry from `requires`, or pick a preset that declares the capability you need.'
    : ''
  throw new SessionCreateError(
    'preset-surface-missing',
    `the agent preset "${effectivePreset}" cannot provide ${names}: ${declaredText}. Capability labels this plugin can check: ${labels}.${mcpText} No Session was made.`,
  )
}

export function commandVerdict(outcome: unknown): { ok: true } | { ok: false; reason: string } {
  const result = (outcome as { result?: { kind?: unknown; text?: unknown } } | undefined)?.result
  const kind = result?.kind
  if (kind === 'success') return { ok: true }
  if (kind === 'error') {
    return { ok: false, reason: typeof result?.text === 'string' && result.text !== '' ? result.text : 'the host rejected the command' }
  }
  // 带上原始形状：形状不符时，这一句就是修下一版的全部依据（省一次重启）。
  return { ok: false, reason: `unrecognized command result (kind=${shortOf(kind)}; raw=${shortOf(outcome).slice(0, 300)})` }
}

// 权限走 `/permission <名>` 命令：宿主把权限预设注册成了一条命令，Pocket 新建会话也用它。
// 这一支**没有回读**（没读 `permission/preset` 事件核对），所以对外只能说「请求了」，
// 不能说「生效了」——除非哪天补上读回。
async function applyPermission(
  ctx: HostCtx,
  controller: NonNullable<HostCtx['sessionController']>,
  sessionId: string,
  permission: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<unknown> {
  const commands = ctx.commands
  if (typeof commands?.execute !== 'function') {
    throw new SessionCreateError('host-missing', 'this harness has no commands.execute, so `permission` was not applied.')
  }
  const agent = (await controller.resolveAgent?.(sessionId))?.agent
  if (agent === undefined) {
    throw new SessionCreateError('options-failed', 'the Session was made but it could not be reached to set its permission (session unavailable).')
  }
  const outcome = await commands.execute(
    agent,
    `/permission ${permission}`,
    [],
    signal ?? AbortSignal.timeout(timeoutMs ?? SESSION_OPTION_TIMEOUT_MS),
  )
  const verdict = commandVerdict(outcome)
  if (!verdict.ok) {
    throw new SessionCreateError('options-failed', `the host refused the permission "${permission}": ${verdict.reason}`)
  }
  // 把 agent 交回调用方：紧接着的 auto 审批策略要写在同一支 agent 上，不再解析一遍。
  return agent
}

// auto 档的第二步：把审批策略压成 `never`，让 auto reviewer 判 deny 时直接终结为拒绝、不弹审批窗。
// 只对 auto 档调用；其它档（宿主默认 danger-full-access 本就写 never）一概不碰，满足「不影响别的设定」。
//
// 为什么直接写会话事件、不走 ApprovalService.setPolicy：那个方法除了写 `approval/policy`，还会往会话里
// inject 一条「The approval policy changed from X to Y (changed by the user)」的 user 消息
// （app.asar 内 dsh-user-approval/lib/index.js:98-110）。这里正是「会话刚建好、还没有任何可见策略」的
// 初始化场景，宿主自己初始化会话时也是直接调底层的 setApprovalPolicy(session, policy)
// （同文件 :63-66，注释写明 "Session initialization uses setApprovalPolicy directly"）。
//
// 边界说清楚：这一步只保证「本步不额外注入一条假消息」。上一步 `/permission auto` 自己走的是
// permission-presets 的 apply → approval.setPolicy，auto 档自带的 approval 是 `ask`、而新会话种子档
// 是 `never`，所以那一步必然已写一条 ask 并注入一句「changed from "never" to "ask"」
// （permission-presets/lib/index.js:222-224、:357，AUTO_PRESET_SPEC 见 :58-61）。
// 结果：会话日志里 ask 在前、never 在后，overrideOf 取最后一条 = never，功能正确；
// 但会话首步会看到一条声称 ask 的 user 消息，读 transcript 时要知道这条是机制产物。
//
// 失败一律 fail-closed：调用方在同一处归档会话并报错 —— 让会话带着 ask 活下去，等于埋一颗整晚卡死的雷。
async function applyDenyOnly(agent: unknown): Promise<string> {
  const session = (agent as { session?: { append?: unknown } } | undefined)?.session
  if (typeof session?.append !== 'function') {
    throw new SessionCreateError(
      'host-missing',
      'this harness exposes no session.append, so an `auto` dispatch cannot be made deny-only.',
    )
  }
  try {
    ;(session.append as (type: string, data: unknown) => unknown)('approval/policy', { policy: AUTO_APPROVAL_POLICY })
  } catch (error) {
    throw new SessionCreateError(
      'options-failed',
      `the Session was made but its approval policy could not be set to "${AUTO_APPROVAL_POLICY}" (${reasonOf(error)}).`,
    )
  }
  return AUTO_APPROVAL_POLICY
}

async function applyTeamMode(
  ctx: HostCtx,
  controller: NonNullable<HostCtx['sessionController']>,
  sessionId: string,
): Promise<void> {
  const teams = ctx.agentTeams
  if (teams === undefined || typeof teams.setEnabled !== 'function') {
    throw new SessionCreateError('host-missing', 'this harness has no agentTeams.setEnabled, so team_mode could not be applied.')
  }
  const agent = (await controller.resolveAgent?.(sessionId))?.agent
  if (agent === undefined) {
    throw new SessionCreateError('options-failed', 'the Session was made but it could not be reached to enable agent teams (session unavailable).')
  }
  try {
    await teams.setEnabled(agent, true)
  } catch (error) {
    throw new SessionCreateError('options-failed', `the Session was made but agent teams could not be enabled (${reasonOf(error)}).`)
  }
}

// 出错那一单也要留痕：既不回 ID、又不记台账，事后谁都没法在会话列表里找到那个空会话。
async function recordFailedDispatch(
  ledgerPath: string,
  record: {
    sessionId: string
    title: string
    placement: string
    promptHead: string
    failure: string
    preset?: string
    permission?: string
    permissionOverriddenFrom?: string
    presetOverriddenFrom?: string
    team_mode?: boolean
    dispatcherSessionId?: string
    returnTo?: string
  },
): Promise<string | undefined> {
  try {
    await appendDispatch(ledgerPath, {
      sessionId: record.sessionId,
      title: record.title,
      placement: record.placement,
      dispatchedAt: Date.now(),
      promptHead: record.promptHead,
      ...(record.preset === undefined ? {} : { preset: record.preset }),
      ...(record.permission === undefined ? {} : { permission: record.permission }),
      ...(record.permissionOverriddenFrom === undefined
        ? {}
        : { permissionOverriddenFrom: record.permissionOverriddenFrom }),
      ...(record.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: record.presetOverriddenFrom }),
      ...(record.team_mode === undefined ? {} : { team_mode: record.team_mode }),
      ...(record.dispatcherSessionId === undefined ? {} : { dispatcherSessionId: record.dispatcherSessionId }),
      ...(record.returnTo === undefined ? {} : { returnTo: record.returnTo }),
      failed: record.failure,
    })
    return undefined
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

// 派出去会话的模型：**与派活的那个 Bot 一致**，取它自己会话正在用的模型（requestHeader().config）。
// 不取全局默认：宿主 create 只转传 sessionId/cwd/agentPreset/reusable，**不转传 model**
// （dsh-api-session-controller/lib 的 create → agents.createSession），不钉就落到
// 「全局默认模型」——2026-11-01 它一度是按量付费的 deepseek-account/deepseek-flash，
// 派出去的会话因此替用户烧了真钱。
// 不写任何模型名做兜底：写死一个名字，provider 或组一改名，这条绑定就静默失效
// （2026-11-02 用户口径）。读不到派活人的模型就不建会话，让调用方把话说清。
async function dispatcherModelRef(
  controller: NonNullable<HostCtx['sessionController']>,
  dispatcherSessionId: string | undefined,
): Promise<{ provider: string; model: string; reasoningEffort?: string } | undefined> {
  if (dispatcherSessionId === undefined) return undefined
  try {
    const resolved = await controller.resolveAgent?.(dispatcherSessionId)
    if (!resolved || 'error' in resolved || !resolved.agent) return undefined
    const session = resolved.agent.session as
      | { requestHeader?: () => { config?: { provider?: string; model?: string; reasoningEffort?: string } } | undefined }
      | undefined
    const config = session?.requestHeader?.()?.config
    if (config === undefined || typeof config.provider !== 'string' || typeof config.model !== 'string') {
      return undefined
    }
    return {
      provider: config.provider,
      model: config.model,
      ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
    }
  } catch {
    return undefined
  }
}

// 显式给的模型 `provider/model`：只认一段斜杠、两边都要有字。写错了就是写错了，不猜、不补默认。
export function parseModelRef(ref: string): { provider: string; model: string } {
  const cut = ref.indexOf('/')
  const provider = cut === -1 ? '' : ref.slice(0, cut).trim()
  const model = cut === -1 ? '' : ref.slice(cut + 1).trim()
  if (provider === '' || model === '') {
    throw new SessionCreateError('model-invalid', `"${ref}" is not a model written as "provider/model"; no Session was made.`)
  }
  return { provider, model }
}

export async function createSessionIn(
  ctx: HostCtx,
  args: CreateArgs,
  opts: CreateSessionOptions = {},
): Promise<CreateResult> {
  let targetDispatcherSessionId = opts.dispatcherSessionId
  let returnToBot: string | undefined
  let returnToSessionId: string | undefined
  if (args.return_to !== undefined && args.return_to.trim() !== '') {
    const resolved = await resolveReturnTo(args.return_to, {
      botStatePath: opts.botStatePath,
      env: opts.env,
      home: opts.home,
    })
    targetDispatcherSessionId = resolved.sessionId
    returnToBot = resolved.botName ?? args.return_to.trim()
    returnToSessionId = resolved.sessionId
  }
  const dispatcherBot = targetDispatcherSessionId === undefined
    ? undefined
    : await resolveBotOfSession(targetDispatcherSessionId, { botStatePath: opts.botStatePath, env: opts.env, home: opts.home })
  const dispatcherBotId = dispatcherBot?.botId
  const missing = preflight(ctx)
  if (missing.length > 0) {
    throw new SessionCreateError('host-missing', `this harness is missing ${missing.join(', ')}; no Session was made.`)
  }
  const { title, prompt, folder, workspace } = validate(args)
  const options = readOptions(args)
  // 显式位置先落进 options，让合并位只补缺：位置定序（显式 > 配置 workspace > 配置 folder）
  // 因此只由 mergeLaunchConfig 一处表达。
  if (workspace !== undefined) options.workspace = workspace
  if (folder !== undefined) options.folder = folder
  // 配置在 preflight 之后、任何会话创建之前读：坏配置 fail-closed，不能让会话落到错的启动档上。
  const launchConfig = loadLaunchConfig({
    env: (opts.env as NodeJS.ProcessEnv | undefined) ?? process.env,
    home: opts.home ?? homedir(),
    // 首次生成模板时读宿主「新建会话」当前默认参数；已有配置时不触碰宿主。
    host: {
      agentDefaultModel: ctx.agentDefaultModel,
      permissionPresets: ctx.permissionPresets,
      agentPresets: ctx.agentPresets,
      agentTeams: ctx.agentTeams,
    },
  })
  const merged = mergeLaunchConfig(options, launchConfig)
  // 「两个都没给」等到合并之后才判：配置里的 workspace/folder 能补上这一单没给的位置。
  // 错误码与文案与改动前逐字一致，只是判定时点从 validate() 后移到配置合并之后。
  const placementWorkspace = options.workspace
  const placementFolder = options.folder
  if (placementWorkspace === undefined && placementFolder === undefined) {
    throw new SessionCreateError('no-placement', 'give exactly one of folder or workspace; no Session was made.')
  }
  const permissionFromConfig = merged.permissionFromConfig
  // 受限档守卫落在合并之后：工具参数与配置文件给的都是同一个最终 permission，同一道闸。
  const configPermissionNote = guardRestrictivePermission(options, permissionFromConfig)
  // 缺省档的判定要在建会话之前做完：它决定这一单到底用 auto 还是全权限，也决定要不要 approval 服务。
  const permissionNote = resolveDefaultPermission(ctx, options) ?? configPermissionNote
  // preset 在建会话之前就要定好：它写进会话 header，会话一开跑就不能再换。
  // 名字错、预设坏了都在这拦下，不建会话（比建完再归档干净）。
  // 选档先跑：拼写错误与坏预设都最先拦下，报错次序与改动前一致
  //（preset 与 model 同时写错时仍报 preset-unknown，不让 agy 守门的模型读取抢到前面）。
  const chosen = await selectPreset(ctx, options, merged.presetFromConfig)
  // agy 守门要读派活人 provider（dispatcherModelRef），controller 的取值因此上移到这一节之前。
  const controller = ctx.sessionController as NonNullable<HostCtx['sessionController']>
  const presetGate = await guardAgyPreset(controller, options, targetDispatcherSessionId)
  if (presetGate.overriddenFrom !== undefined) options.presetOverriddenFrom = presetGate.overriddenFrom
  // 落座值：显式档名/配置档名写该名；auto 时不写（沿用历史口径，台账里也不会多出没设过的字段）。
  // agy 覆盖时重新校验一次 standard——与改动前一样，宿主没有 standard 就整单失败。
  // 决定落座值时 auto 分两种情况：宿主给了默认档 → 那就是这一单的档，照实记；
  // 宿主没有默认档 → 兜底 standard 只是「没设过」，结果里仍不写 preset（与改动前同口径）。
  const autoLanded = chosen.source === 'auto-host-default'
  const preset = presetGate.overriddenFrom === undefined
    ? (options.preset === undefined && !autoLanded ? undefined : chosen.effectivePreset)
    : await resolvePreset(ctx, presetGate.presetInput ?? 'standard')
  const effectivePreset = preset ?? chosen.effectivePreset
  const presetSource: PresetSource = presetGate.overriddenFrom === undefined ? chosen.source : 'tool'
  const presetNote = presetNoteOf(effectivePreset, presetSource, presetGate.overriddenFrom)
  // requires 的核对落在建会话之前：声明面缺失、不可读、缺项都整单失败，不留一个空会话。
  await assertRequiredSurfaces(ctx, options.requires, effectivePreset)
  // 权限那一路缺服务也在建会话之前拦下：check 在 applyPermission 里也有，但那时会话已经建了，
  // 只能建完再归档，白留一个空会话。
  if (options.permission !== undefined && typeof ctx.commands?.execute !== 'function') {
    throw new SessionCreateError('host-missing', 'this harness has no commands.execute, so `permission` could not be applied. No Session was made.')
  }
  // auto 档还要求 approval 服务：缺了就在建会话之前拦下，别建完再归档白留一个空会话。
  if (options.permission === AUTO_PERMISSION && ctx.approval === undefined) {
    throw new SessionCreateError(
      'host-missing',
      'this harness has no approval service, so an `auto` dispatch cannot be made deny-only. No Session was made.',
    )
  }
  const { placement, text } = await resolvePlacement(ctx, placementFolder, placementWorkspace)

  // 模型必须在**建会话之前**定下来：显式给的用显式值，否则用派活那个 Bot 正在用的模型。
  // 两者都没有就整单不建——宁可失败，也不留一条会落到宿主全局默认模型上的会话
  //（那正是 2026-11-01 烧钱的那条路）。这两条取值里没有任何写死的模型名。
  const explicit = options.model === undefined ? undefined : parseModelRef(options.model)
  const created = await controller.create?.({ ...placement, agentPreset: effectivePreset })
  const sessionId = created?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new SessionCreateError('no-session-id', 'the host returned no session id; nothing was written.')
  }
  const ledgerPath = opts.ledger ?? defaultLedgerPath()

  // 失败不阻断：改名是重要体验，但实测偶见包装的重命名接口挂了。
  let renamed = true
  try {
    const resolved = await controller.resolveAgent?.(sessionId)
    if (!resolved || 'error' in resolved) {
      throw new Error(resolved?.error?.message ?? 'session unavailable')
    }
    await ctx.sessionTitle?.rename?.(resolved.agent?.session, title)
  } catch {
    renamed = false
  }

  // effort 只有模型被钉死时才有意义：selectModel 是唯一能把 effort 落到会话上的入口。
  // 没给显式/config effort 时，从派活 Bot 的 requestHeader 读同一个来源（dispatcherModelRef）。
  const dispatcherRef =
    explicit !== undefined && options.effort === undefined
      ? await dispatcherModelRef(controller, targetDispatcherSessionId)
      : undefined
  const resolvedEffort = options.effort ?? dispatcherRef?.reasoningEffort

  // 模型处理：显式指定则按显式值调用 selectModel 钉死；未显式指定则跟随 DSH 宿主默认（客户端 GUI 顶部所选）
  let model: string | undefined
  let modelNote: string | undefined
  if (explicit !== undefined) {
    model = `${explicit.provider}/${explicit.model}`
    try {
      if (controller.selectModel === undefined) throw new Error('the host exposes no selectModel')
      await controller.selectModel({
        sessionId,
        provider: explicit.provider,
        model: explicit.model,
        ...(resolvedEffort === undefined ? {} : { reasoningEffort: resolvedEffort }),
      })
    } catch (error) {
      modelNote = `the Session model was NOT pinned to ${model} (${reasonOf(error)}); it may fall back to the host default model — check its model before it spends anything.`
    }
  } else {
    // 跟随宿主默认：从新建会话回读当前宿主赋给它的默认模型，用于回执与台账展示
    const defaultRef = await dispatcherModelRef(controller, sessionId)
    if (defaultRef !== undefined) {
      model = `${defaultRef.provider}/${defaultRef.model}`
    }
  }

  // 权限必须在投提示词之前设好（会话一开跑，用户看到的默认档就已经定了）。
  // 设不成就整单失败并归档 —— 让用户在错档下干活，比不派这一单更糟。
  let approvalPolicy: string | undefined
  if (options.permission !== undefined) {
    try {
      const agent = await applyPermission(ctx, controller, sessionId, options.permission, opts.signal, opts.timeoutMs)
      // auto 档必须在 /permission 之后紧跟一步：`/permission auto` 自己会把策略写成 ask，这一步把它压回 never。
      if (options.permission === AUTO_PERMISSION) approvalPolicy = await applyDenyOnly(agent)
    } catch (error) {
      const archived = await archiveQuietly(ctx, sessionId)
      const tail = archived.ok
        ? `the Session ${sessionId} was archived.`
        : `the Session ${sessionId} may still be in the session list (archiving it failed: ${archived.reason}).`
      // 归档失败时这单既没 ID 也没账，事后谁都找不到那个空会话 —— 补一条台账。
      const failure = error instanceof Error ? error.message : String(error)
      const ledgerNote = await recordFailedDispatch(ledgerPath, {
        sessionId,
        title,
        placement: text,
        promptHead: headOf(prompt, 200),
        failure,
        ...(effectivePreset === 'standard' && options.preset === undefined ? {} : { preset: effectivePreset }),
        ...(options.permission === undefined ? {} : { permission: options.permission }),
        ...(options.permissionOverriddenFrom === undefined
          ? {}
          : { permissionOverriddenFrom: options.permissionOverriddenFrom }),
        ...(options.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: options.presetOverriddenFrom }),
        ...(targetDispatcherSessionId === undefined ? {} : { dispatcherSessionId: targetDispatcherSessionId }),
        ...(dispatcherBotId === undefined ? {} : { dispatcherBotId }),
        ...(returnToBot === undefined ? {} : { returnTo: returnToBot }),
      })
      const note = ledgerNote === undefined
        ? ` It was recorded in the dispatch ledger (${ledgerPath}) so it can be found later.`
        : ` The dispatch ledger could not record it either (${ledgerNote}); keep this id by hand.`
      const code = error instanceof SessionCreateError ? error.code : 'options-failed'
      throw new SessionCreateError(code, `the Session was made but its permission was not applied (${reasonOf(error)}); ${tail}${note}`)
    }
  }
  if (options.team_mode === true) {
    try {
      await applyTeamMode(ctx, controller, sessionId)
    } catch (error) {
      const archived = await archiveQuietly(ctx, sessionId)
      const tail = archived.ok
        ? `the Session ${sessionId} was archived.`
        : `the Session ${sessionId} may still be in the session list (archiving it failed: ${archived.reason}).`
      const failure = error instanceof Error ? error.message : String(error)
      const ledgerNote = await recordFailedDispatch(ledgerPath, {
        sessionId,
        title,
        placement: text,
        promptHead: headOf(prompt, 200),
        failure,
        ...(effectivePreset === 'standard' && options.preset === undefined ? {} : { preset: effectivePreset }),
        ...(options.permission === undefined ? {} : { permission: options.permission }),
        ...(options.permissionOverriddenFrom === undefined
          ? {}
          : { permissionOverriddenFrom: options.permissionOverriddenFrom }),
        ...(options.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: options.presetOverriddenFrom }),
        team_mode: true,
        ...(targetDispatcherSessionId === undefined ? {} : { dispatcherSessionId: targetDispatcherSessionId }),
        ...(dispatcherBotId === undefined ? {} : { dispatcherBotId }),
        ...(returnToBot === undefined ? {} : { returnTo: returnToBot }),
      })
      const note = ledgerNote === undefined
        ? ` It was recorded in the dispatch ledger (${ledgerPath}) so it can be found later.`
        : ` The dispatch ledger could not record it either (${ledgerNote}); keep this id by hand.`
      const code = error instanceof SessionCreateError ? error.code : 'options-failed'
      throw new SessionCreateError(code, `the Session was made but team_mode could not be applied (${reasonOf(error)}); ${tail}${note}`)
    }
  }

  const applied: SessionOptions = {
    ...(preset === undefined ? {} : { preset }),
    ...(options.permission === undefined ? {} : { permission: options.permission }),
    ...(options.permissionOverriddenFrom === undefined
      ? {}
      : { permissionOverriddenFrom: options.permissionOverriddenFrom }),
    ...(options.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: options.presetOverriddenFrom }),
    ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
    ...(model === undefined ? {} : { model }),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.team_mode === undefined ? {} : { team_mode: options.team_mode }),
    ...(options.deadlineMinutes === undefined ? {} : { deadlineMinutes: options.deadlineMinutes }),
  }

  try {
    await controller.prompt?.(
      {
        requestId: randomUUID(),
        sessionId,
        mode: 'queue', // 新会话还没跑起来：steer 只往「正在跑的轮」里插，起不动这一轮，必须用 queue
        content: [{ type: 'text', text: withTerminalMarkInstruction(prompt) }],
      },
      // opts.signal 优先：调用方自带取消信号时用它（也让它可被单测 —— bun 1.3.13 的
      // AbortSignal.timeout 在没有其它待办定时器时不触发，只有它一个 pending 时会永久挂住）。
      opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? PROMPT_TIMEOUT_MS),
    )
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const archived = await archiveQuietly(ctx, sessionId)
    const tail = archived.ok
      ? `the Session ${sessionId} was archived.`
      : `the Session ${sessionId} may still be in the session list (archiving it failed: ${archived.reason}).`
    throw new SessionCreateError('prompt-failed', `the Session was made but the prompt did not go through (${reason}); ${tail}`)
  }

  // 会话已经在跑了，台账写不进去不该把整次派送判成失败 —— 但必须如实回报，
  // 否则调用方会以为「ID 记住了」，事后无处可查。
  let ledgerError: string | undefined
  try {
    await appendDispatch(ledgerPath, {
      sessionId,
      title,
      placement: text,
      dispatchedAt: Date.now(),
      promptHead: headOf(prompt, 200),
      ...(applied.preset === undefined ? {} : { preset: applied.preset }),
      ...(applied.permission === undefined ? {} : { permission: applied.permission }),
      ...(applied.permissionOverriddenFrom === undefined
        ? {}
        : { permissionOverriddenFrom: applied.permissionOverriddenFrom }),
      ...(applied.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: applied.presetOverriddenFrom }),
      ...(applied.approvalPolicy === undefined ? {} : { approvalPolicy: applied.approvalPolicy }),
      ...(applied.model === undefined ? {} : { model: applied.model }),
      ...(applied.effort === undefined ? {} : { effort: applied.effort }),
      ...(applied.team_mode === undefined ? {} : { team_mode: applied.team_mode }),
      ...(applied.deadlineMinutes === undefined ? {} : { deadlineMinutes: applied.deadlineMinutes }),
      ...(targetDispatcherSessionId === undefined ? {} : { dispatcherSessionId: targetDispatcherSessionId }),
      ...(dispatcherBotId === undefined ? {} : { dispatcherBotId }),
      ...(returnToBot === undefined ? {} : { returnTo: returnToBot }),
    })
  } catch (error) {
    ledgerError = error instanceof Error ? error.message : String(error)
  }

  // deadline watch（插件自管的兜底）：显式参数 > 配置 > 近 30 条样本的 p95×1.2；样本不足就不建，
  // 如实出 note。记账失败（含 outbox 被禁用）不失败整单 —— 兜底缺席要被看见，但不许拖垮派单。
  let deadlineNote: string | undefined
  const outboxDisabled = ((opts.env ?? process.env).DSH_SESSION_CREATE_OUTBOX_DISABLE ?? '').trim() === '1'
  if (ledgerError === undefined && !outboxDisabled) {
    let minutes = options.deadlineMinutes
    if (minutes === undefined) {
      try {
        const seconds = suggestDeadlineSeconds(await readLedger(ledgerPath))
        if (seconds !== undefined) minutes = seconds / 60
      } catch {
        // 样本读不出来就当没有样本：不建 watch，下面如实说。
      }
    }
    if (minutes === undefined) {
      deadlineNote = 'no deadline watch was armed: fewer than 5 completed dispatches are on the ledger, so no duration can be suggested yet.'
    } else {
      const dispatchedAt = Date.now()
      const dueAt = dispatchedAt + minutes * 60_000
      try {
        await mutateOutbox(
          defaultOutboxPath(opts.env ?? process.env, opts.home ?? homedir(), ledgerPath),
          entries =>
            enqueueDeadline(entries, {
              sessionId,
              dispatcherSessionId: targetDispatcherSessionId,
              ...(dispatcherBotId === undefined ? {} : { dispatcherBotId }),
              ...(returnToBot === undefined ? {} : { returnTo: returnToBot }),
              mark: '',
              endTime: dueAt,
              status: 'pending',
              attempts: 0,
              createdAt: dispatchedAt,
              deadline: { dueAt, intervalMs: 60_000 },
            }),
          dispatchedAt,
        )
        deadlineNote = `an internal deadline watch was armed for this dispatch (${Math.round(minutes)} minutes): the plugin checks quietly, and if the Session is still unclosed at the deadline it asks you once to step in.`
      } catch (error) {
        deadlineNote = `no deadline watch was armed: the receipt outbox could not record it (${error instanceof Error ? error.message : String(error)}).`
      }
    }
  } else if (ledgerError !== undefined) {
    deadlineNote = 'no deadline watch was armed: the dispatch ledger could not be written, so there is nothing to watch.'
  } else {
    deadlineNote = 'no deadline watch was armed: the receipt outbox is disabled by DSH_SESSION_CREATE_OUTBOX_DISABLE=1.'
  }

  return {
    sessionId,
    title,
    placement: text,
    renamed,
    ...applied,
    presetNote,
    ledgerPath,
    ...(permissionNote === undefined ? {} : { permissionNote }),
    ...(modelNote === undefined ? {} : { modelNote }),
    ...(ledgerError === undefined ? {} : { ledgerError }),
    ...(deadlineNote === undefined ? {} : { deadlineNote }),
    ...(returnToBot === undefined ? {} : { returnTo: returnToBot }),
    ...(returnToSessionId === undefined ? {} : { returnToSessionId }),
  }
}

// ---------------------------------------------------------------------------
export function defaultBotStatePath(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  const explicit = (env.DSH_BOT_STATE_PATH ?? '').trim()
  if (explicit !== '') return explicit
  const root = (env.DSH_HOME ?? '').trim() || join(home, '.dsh')
  return join(root, 'bot', 'state.json')
}

export async function resolveReturnTo(
  target: string,
  opts: { botStatePath?: string; env?: Record<string, string | undefined>; home?: string } = {},
): Promise<{ sessionId: string; botName?: string; botId?: string }> {
  const trimmed = (target ?? '').trim()
  if (trimmed === '') {
    throw new SessionCreateError('invalid-return-to', 'return_to must not be empty.')
  }
  const statePath = opts.botStatePath ?? defaultBotStatePath(opts.env, opts.home)
  try {
    const raw = await readFile(statePath, 'utf8')
    const parsed = JSON.parse(raw) as {
      bots?: Record<string, { id?: string; name?: string; role?: string; aliases?: string[]; sessionId?: string }>
    }
    const bots = parsed?.bots ?? {}
    const lower = trimmed.toLowerCase()
    for (const [id, bot] of Object.entries(bots)) {
      const name = bot?.name ?? ''
      const role = bot?.role ?? ''
      const aliases = Array.isArray(bot?.aliases) ? bot.aliases : []
      const matches = id.toLowerCase() === lower
        || name.toLowerCase() === lower
        || role.toLowerCase() === lower
        || (bot?.sessionId ?? '').toLowerCase() === lower
        || aliases.some(a => typeof a === 'string' && a.toLowerCase() === lower)
      if (matches) {
        const targetSession = bot?.sessionId || bot?.id || id
        return { sessionId: targetSession, botName: name || id, botId: id }
      }
    }
  } catch {
    // state.json cannot be read or parsed
  }
  if (trimmed.startsWith('session-')) {
    return { sessionId: trimmed }
  }
  throw new SessionCreateError(
    'unknown-return-target',
    `unknown return_to Bot or Session "${trimmed}"; could not resolve to a Bot in state.json or a valid session id.`,
  )
}

type BotStateEntry = { id?: unknown; name?: unknown; sessionId?: unknown; segments?: unknown }

type BotState = { bots: Record<string, BotStateEntry> }

const BOT_STATE_SLOT = 'bot-state'

/**
 * state.json 读不出来（不存在 / 坏 JSON / bots 形状不对）一律 undefined，绝不抛。
 * 走 stat 键缓存：一次进度扫描里多个派单方共用同一份读结果，文件没变时只剩一次 stat。
 * 解析失败返回 undefined 且**不装槽**——坏 JSON 不许被缓存粘住（否则修好文件也读不到新内容）。
 */
async function readBotState(path: string): Promise<BotState | undefined> {
  try {
    return await readThrough<BotState>(BOT_STATE_SLOT, path, raw => {
      try {
        const parsed = JSON.parse(raw) as { bots?: unknown }
        const bots = parsed?.bots
        if (typeof bots !== 'object' || bots === null || Array.isArray(bots)) return undefined
        return { bots: bots as Record<string, BotStateEntry> }
      } catch {
        return undefined
      }
    })
  } catch {
    // 读不出来（权限、路径是目录、盘掉线）与以前一样按「没有状态」处理，绝不抛。
    return undefined
  }
}

type BotStateOpts = { botStatePath?: string; env?: Record<string, string | undefined>; home?: string; botState?: BotState }

/** 一次读、多批用：调用方（runProgressScan）先读一次再传下去。 */
async function loadBotState(opts: BotStateOpts): Promise<BotState | undefined> {
  return readBotState(opts.botStatePath ?? defaultBotStatePath(opts.env, opts.home))
}

function botLabelOf(botId: string | undefined, botName: string | undefined): string {
  if (botName !== undefined && botName !== '') return botName
  return botId ?? 'the dispatching Bot'
}

function currentSessionOf(bot: BotStateEntry | undefined): string {
  const sessionId = bot?.sessionId
  return typeof sessionId === 'string' ? sessionId : ''
}

function botNameOf(bot: BotStateEntry | undefined, fallbackId: string): string {
  const name = bot?.name
  return typeof name === 'string' && name !== '' ? name : fallbackId
}

/**
 * 按会话 id 反查 Bot：当前 sessionId 优先；其次 segments[] 且只有一个 Bot 命中才认。
 * 反查不到、state 读不出来、多个 Bot 同时命中 —— 都返回 undefined（不猜）。
 */
export async function resolveBotOfSession(
  sessionId: string,
  opts: BotStateOpts = {},
): Promise<{ botId: string; botName: string; sessionId: string; matchedBy: 'current' | 'segments' } | undefined> {
  const wanted = (sessionId ?? '').trim()
  if (wanted === '') return undefined
  const state = opts.botState ?? (await readBotState(opts.botStatePath ?? defaultBotStatePath(opts.env, opts.home)))
  if (state === undefined) return undefined
  const bots = Object.entries(state.bots).filter(([, bot]) => typeof bot === 'object' && bot !== null)
  for (const [botId, bot] of bots) {
    if (currentSessionOf(bot) === wanted) {
      return { botId, botName: botNameOf(bot, botId), sessionId: wanted, matchedBy: 'current' }
    }
  }
  const segmentHits: [string, BotStateEntry][] = []
  for (const [botId, bot] of bots) {
    const segments = Array.isArray(bot.segments) ? bot.segments : []
    const hit = segments.some(segment => typeof segment === 'object' && segment !== null && (segment as { sessionId?: unknown }).sessionId === wanted)
    if (hit) segmentHits.push([botId, bot])
  }
  if (segmentHits.length !== 1) return undefined
  const [botId, bot] = segmentHits[0]
  const current = currentSessionOf(bot)
  if (current === '') return undefined
  return { botId, botName: botNameOf(bot, botId), sessionId: current, matchedBy: 'segments' }
}

export type DispatcherTarget = {
  /** 投递目标：Bot 此刻的会话 id，或台账里的旧 id。 */
  sessionId: string
  botId?: string
  botName?: string
  /** 这一单是否归属某个 Bot —— 决定结清是否受权威条件约束。 */
  botKnown: boolean
  /** 目标 id 是否恰等于该 Bot 此刻的 sessionId。 */
  authoritative: boolean
  source: 'bot-id' | 'current-session' | 'segments' | 'legacy'
}

/**
 * 台账行 / 账条目 → 投递目标。四层依次降级，每层失败都往下走、不抛：
 * ① 派单期记下的 dispatcherBotId → 该 Bot 此刻的 sessionId；
 * ② 反查「bots[*].sessionId 等于台账 id」；
 * ③ 反查 bots[*].segments[].sessionId（唯一命中才认）；
 * ④ 都不命中 → 台账 id（今天的行为）。
 */
export async function resolveDispatcherTarget(
  record: { dispatcherSessionId?: unknown; dispatcherBotId?: unknown },
  opts: BotStateOpts = {},
): Promise<DispatcherTarget> {
  const ledgerId = typeof record?.dispatcherSessionId === 'string' ? record.dispatcherSessionId : ''
  const recordedBotId = typeof record?.dispatcherBotId === 'string' ? record.dispatcherBotId : ''
  if (recordedBotId !== '') {
    const state = opts.botState ?? (await readBotState(opts.botStatePath ?? defaultBotStatePath(opts.env, opts.home)))
    const bot = state?.bots[recordedBotId]
    const current = currentSessionOf(bot)
    if (bot !== undefined && typeof bot === 'object' && current !== '') {
      return { sessionId: current, botId: recordedBotId, botName: botNameOf(bot, recordedBotId), botKnown: true, authoritative: true, source: 'bot-id' }
    }
    // Bot 已不存在、或此刻没有会话：botKnown 由派单期记下的身份决定，不由本次读盘成败决定。
    return { sessionId: ledgerId, botId: recordedBotId, botKnown: true, authoritative: false, source: 'bot-id' }
  }
  if (ledgerId === '') return { sessionId: '', botKnown: false, authoritative: false, source: 'legacy' }
  const bySession = await resolveBotOfSession(ledgerId, opts)
  if (bySession === undefined) return { sessionId: ledgerId, botKnown: false, authoritative: false, source: 'legacy' }
  return {
    sessionId: bySession.sessionId,
    botId: bySession.botId,
    botName: bySession.botName,
    botKnown: true,
    authoritative: true,
    source: bySession.matchedBy === 'current' ? 'current-session' : 'segments',
  }
}

export const LEDGER_FILE = 'dispatched-sessions.jsonl'

// 本插件自己的数据目录：`$DSH_HOME/bot/session-create`（DSH_HOME 缺省 ~/.dsh）。
// 为什么放在 `bot/` 下（用户 2026-10-26 定）：「Bot 派活 → 工作区会话 → 把结果取回来」这条交接
// 记录属于 DS Bot 自己的账，不该与 DS Bot 平级另立一处。DS Bot 自己的 home 就是 `<DSH_HOME>/bot`
// ——`ds-bot/index.js:57` 逐字 `const home = config.home ?? join(dshHome, 'bot')`，本插件跟随同一规则。
// **路径一律在这里按运行时算**（2026-11-02 用户定）：本仓任何文件里都不许出现盘符写死的路径、
// 用户名或本机目录名；要换个落点就加一个 env 覆盖。守卫用例见 test/autoresume.test.ts。
export function sessionCreateDir(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  const root = (env.DSH_HOME ?? '').trim() || join(home, '.dsh')
  return join(root, 'bot', 'session-create')
}

// 台账落点：`<数据目录>/dispatched-sessions.jsonl`。
// 例外：若 ds-bot 的 home 被它自己的 profile 配置（`config.home`）改到别处，须用
// DSH_SESSION_CREATE_LEDGER 手动对齐——本插件读不到 ds-bot 的配置。
export function defaultLedgerPath(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  const explicit = (env.DSH_SESSION_CREATE_LEDGER ?? '').trim()
  if (explicit !== '') return explicit
  return join(sessionCreateDir(env, home), LEDGER_FILE)
}

export type DispatchRecord = {
  sessionId: string
  title: string
  placement: string
  dispatchedAt: number
  promptHead: string
  preset?: string
  permission?: string
  permissionOverriddenFrom?: string
  presetOverriddenFrom?: string
  effort?: string
  team_mode?: boolean
  deadlineMinutes?: number
  failed?: string
  dispatcherSessionId?: string
  dispatcherBotId?: string
  returnTo?: string
  lastReadSeq?: number
  lastReadAt?: number
  notifiedAt?: number
}

export function headOf(text: string, max: number): string {
  if (text.length <= max) return text
  // 不切半个字符：如果 max 位置上正好是高代理项，就退一格。
  return text.slice(0, /[\uD800-\uDBFF]/.test(text[max - 1] ?? '') ? max - 1 : max)
}

const ledgerWriting = new Map<string, Promise<unknown>>()

/**
 * 台账写串行：同一份台账的「追加一行」与「整份重写」按调用顺序落盘。
 * 不串行的话，trimLedger 读完到 rename 之间落进来的追加会被重写整份吃掉（丢派送行）。
 */
async function withLedgerLock<T>(ledgerPath: string, task: () => Promise<T>): Promise<T> {
  const previous = ledgerWriting.get(ledgerPath) ?? Promise.resolve()
  const next = previous.then(task)
  // 链上只留「已结束」这一事实，不让一次失败把后续写全部带进拒绝态。
  ledgerWriting.set(
    ledgerPath,
    next.then(
      () => undefined,
      () => undefined,
    ),
  )
  return next
}

// ---------------------------------------------------------------------------
// 台账读缓存（stat 键槽）与「已读/已通知」合并写队列
//
// 台账是进程里最热的读点：每读一次转写就 markRead 一次，而 markRead 以前要整份 readFile +
// 逐行 JSON.parse，再走 appendDispatch 的同步 trim（trim 自己又读一遍台账与回执账）。
// 现在读侧只有一次 stat（文件没变就直返上次解析结果），写侧只改内存、600 ms 一拍合并落盘。
// ---------------------------------------------------------------------------

const LEDGER_SLOT = 'ledger'

/** 槽值：`records` 恒按 `dispatchedAt` 升序，`index` 与它是同一批对象的引用，写者必须同时维护两者。 */
type LedgerSlotValue = { records: DispatchRecord[]; index: Map<string, DispatchRecord> }

/** 台账解析：坏行跳过、同会话只留最后一条、按派送时间升序（读路径的唯一口径）。 */
function parseLedger(text: string): LedgerSlotValue {
  const bySession = new Map<string, DispatchRecord>()
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const record = JSON.parse(line) as DispatchRecord
      if (typeof record?.sessionId !== 'string' || record.sessionId === '') continue
      bySession.set(record.sessionId, record)
    } catch {
      /* 坏行跳过 */
    }
  }
  const records = [...bySession.values()]
  // 按派送时间升序（同一时间保持原有先后，Array.sort 是稳定的）。append 顺序与时间一致时等价，
  // 但时间更权威：同一会话被重复派送时，先出现的旧记录不该压过后来那一单。
  records.sort((a, b) => (Number(a.dispatchedAt) || 0) - (Number(b.dispatchedAt) || 0))
  return { records, index: new Map(records.map(record => [record.sessionId, record])) }
}

/** 把一条记录写进槽：同会话替换原槽位后统一按 `dispatchedAt` 重排（100 条量级，代价可忽略）。 */
function putRecordInSlot(slot: LedgerSlotValue, record: DispatchRecord): void {
  const existing = slot.index.get(record.sessionId)
  if (existing === undefined) {
    slot.records.push(record)
  } else {
    const position = slot.records.indexOf(existing)
    if (position >= 0) slot.records[position] = record
  }
  slot.records.sort((a, b) => (Number(a.dispatchedAt) || 0) - (Number(b.dispatchedAt) || 0))
  slot.index.set(record.sessionId, record)
}

/** 合并写队列：每台账一份 `Map<sessionId, record>`（后写覆盖前写，同会话多次标记天然合并）。 */
const pendingMarks = new Map<string, Map<string, DispatchRecord>>()
const ledgerTicks = new Map<string, ReturnType<typeof setTimeout>>()
/** 冷启动后已经建过槽的台账：第一次 append 挂一拍异步建槽，之后不再每次都挂。 */
const ledgerBootstrapped = new Set<string>()

/** 标记落盘窗口：默认 600 ms（报告口径 500 ms–2 s 的中值），env 可覆盖。 */
export const MARK_FLUSH_ENV = 'DSH_SESSION_CREATE_MARK_FLUSH_MS'
export const DEFAULT_MARK_FLUSH_MS = 600
/** 窗口夹取区间：低于 100 ms 等于每标记一次系统调用，高于 5000 ms 硬杀丢的标记太多。 */
export const MARK_FLUSH_MIN_MS = 100
export const MARK_FLUSH_MAX_MS = 5000

export function markFlushMs(env: Record<string, string | undefined> = process.env): number {
  const raw = (env[MARK_FLUSH_ENV] ?? '').trim()
  if (raw === '') return DEFAULT_MARK_FLUSH_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return DEFAULT_MARK_FLUSH_MS
  return Math.min(MARK_FLUSH_MAX_MS, Math.max(MARK_FLUSH_MIN_MS, Math.trunc(parsed)))
}

function unrefTimer(handle: ReturnType<typeof setTimeout>): void {
  ;(handle as unknown as { unref?: () => void }).unref?.()
}

/** 挂一拍合并写节拍（同一台账同时只有一个）。定时器 unref，不拦进程退出。 */
function armLedgerTick(ledgerPath: string): void {
  if (ledgerTicks.has(ledgerPath)) return
  const handle = setTimeout(() => {
    ledgerTicks.delete(ledgerPath)
    void runLedgerMaintenance(ledgerPath).catch((error: unknown) => {
      console.warn(`[dsbot-session-create] the ledger maintenance tick for ${ledgerPath} failed (${reasonOf(error)}).`)
    })
  }, markFlushMs())
  unrefTimer(handle)
  ledgerTicks.set(ledgerPath, handle)
}

function disarmLedgerTick(ledgerPath: string): void {
  const handle = ledgerTicks.get(ledgerPath)
  if (handle === undefined) return
  clearTimeout(handle)
  ledgerTicks.delete(ledgerPath)
}

/** 把队列里的标记一次 append 落盘。失败保留队列、记一行声，下一拍重试。 */
async function flushMarksLocked(ledgerPath: string): Promise<void> {
  const queue = pendingMarks.get(ledgerPath)
  if (queue === undefined || queue.size === 0) return
  const value = peekSlot<LedgerSlotValue>(LEDGER_SLOT, ledgerPath)
  const key = peekSlotKey(LEDGER_SLOT, ledgerPath)
  // 待写标记若已被后续同会话 appendDispatch 覆盖，以槽内当前记录为准：否则文件末行会退回旧版本，
  // 与已按新记录重排的缓存视图不一致。
  const batch = [...queue.entries()]
  const records = batch.map(([, record]) => value?.index.get(record.sessionId) ?? record)
  const text = records.map(record => `${JSON.stringify(record)}\n`).join('')
  try {
    await appendFile(ledgerPath, text, 'utf8')
  } catch (error) {
    console.warn(`[dsbot-session-create] ${queue.size} ledger mark(s) could not be written to ${ledgerPath} (${reasonOf(error)}); they stay queued for the next flush.`)
    armLedgerTick(ledgerPath)
    return
  }
  // 只清掉本批次里仍是同一记录对象的键：append 挂起期间新入队的标记属于下一批，不能被顺手删掉。
  for (const [sessionId, record] of batch) {
    if (queue.get(sessionId) === record) queue.delete(sessionId)
  }
  if (queue.size === 0) pendingMarks.delete(ledgerPath)
  if (value !== undefined && key !== undefined) {
    // 槽里那批记录已经是队列里最新的版本（进队时就地替换过），装槽只需按字节增量校验。
    await installSlot(LEDGER_SLOT, ledgerPath, value, key.size + Buffer.byteLength(text))
  } else {
    // 冷启动没有槽：flush 完再读一次，建槽的同时把刚写的行读进来。
    await readLedger(ledgerPath)
  }
}

/** 节拍内的按需修剪（自己持写锁；调用方不要已经握着锁）。 */
async function trimLedgerOnTick(ledgerPath: string): Promise<void> {
  try {
    await withLedgerLock(ledgerPath, () => trimLedgerLocked(ledgerPath))
  } catch (error) {
    // 修剪是维护动作：读不出来、写不进去都如实放过，派送主链路照常（与旧 appendDispatch 里的 try/catch 同口径）。
    console.warn(`[dsbot-session-create] the dispatch ledger ${ledgerPath} could not be trimmed (${reasonOf(error)}).`)
  }
}

/**
 * 一拍维护：先落标记；再保证槽存在（只 append 不标记的进程靠这一步拿到 index）；
 * 最后按 `index.size > LEDGER_MAX_SESSIONS` 修剪——语义与原来的「每次追加都 trim」一样，只是时机换到节拍上。
 * 本身不持写锁：每一步各自取锁，避免与 trimLedger 的锁嵌套。
 */
async function runLedgerMaintenance(ledgerPath: string): Promise<void> {
  await withLedgerLock(ledgerPath, () => flushMarksLocked(ledgerPath))
  ledgerBootstrapped.add(ledgerPath)
  await readLedger(ledgerPath)
  const value = peekSlot<LedgerSlotValue>(LEDGER_SLOT, ledgerPath)
  if (value === undefined || value.index.size <= LEDGER_MAX_SESSIONS) return
  await trimLedgerOnTick(ledgerPath)
}

/**
 * 把队列里还没落盘的「已读/已通知」标记立刻写完（收口、测试与 `trimLedger` 前置用）。
 * 不给台账路径就把所有挂着的台账都冲一遍——含只为「冷启动建槽」挂起来的那一拍。
 */
export async function flushLedgerWrites(ledgerPath?: string): Promise<void> {
  const targets = ledgerPath === undefined
    ? [...new Set([...pendingMarks.keys(), ...ledgerTicks.keys()])]
    : [ledgerPath]
  for (const target of targets) {
    disarmLedgerTick(target)
    await runLedgerMaintenance(target)
  }
}

/** 只冲标记、不做维护（`trimLedger` 用：待写行必须先落在重写之前，否则会被重写吃掉）。 */
async function flushPendingMarks(ledgerPath: string): Promise<void> {
  disarmLedgerTick(ledgerPath)
  await withLedgerLock(ledgerPath, () => flushMarksLocked(ledgerPath))
}

/** 追加一条派送记录。文件不存在就建目录再建文件；写后就地更新槽（槽不在场不为了建槽去读文件）。 */
export async function appendDispatch(ledgerPath: string, record: DispatchRecord): Promise<void> {
  await withLedgerLock(ledgerPath, async () => {
    await mkdir(dirname(ledgerPath), { recursive: true })
    const line = `${JSON.stringify(record)}\n`
    const value = peekSlot<LedgerSlotValue>(LEDGER_SLOT, ledgerPath)
    const key = peekSlotKey(LEDGER_SLOT, ledgerPath)
    await appendFile(ledgerPath, line, 'utf8')
    if (value !== undefined && key !== undefined) {
      putRecordInSlot(value, record)
      // 按字节增量校验：外部写者插在我们写与 stat 之间，键就对不上，槽作废、下一次读重新解析。
      await installSlot(LEDGER_SLOT, ledgerPath, value, key.size + Buffer.byteLength(line))
    }
  })
  // 冷启动的第一次追加、以及已越顶时，挂一拍异步维护：append 主链路不 await 全量读。
  // 只 append 不 markRead 的进程（连续派单）就是靠这一拍建槽并按 index.size 修剪，不会无界增长。
  if (!ledgerBootstrapped.has(ledgerPath)) armLedgerTick(ledgerPath)
  else if ((peekSlot<LedgerSlotValue>(LEDGER_SLOT, ledgerPath)?.index.size ?? 0) > LEDGER_MAX_SESSIONS) armLedgerTick(ledgerPath)
}

/**
 * 读台账，按会话去重（同一 ID 只留最后一条），返回按派送时间升序的列表（最旧在前）。
 * 坏行跳过：台账是日志，坏一行不该让整条线读不出来。
 *
 * 命中缓存时返回 `records` 的浅拷贝：100 个指针的 slice 相比全量解析可忽略，
 * 换来「调用方 push/sort 不会污染缓存」。
 *
 * **文件不存在**与**文件读不出来**是两件事，必须分开（Truth-Guard 闸门二退回 2，2026-10-26）：
 * 前者意味着「一单都还没派送过」，返回空是对的；后者（权限、被占用、路径其实是个目录、盘掉线）
 * 若也当成空，调用方就会说出一句与事实相反的话——「还没派送过」，用户会以为活根本没派出去。
 * 所以非 ENOENT 一律如实抛出，由上层把原因带给用户。
 */
export async function readLedger(ledgerPath: string): Promise<DispatchRecord[]> {
  try {
    const value = await readThrough<LedgerSlotValue>(LEDGER_SLOT, ledgerPath, parseLedger)
    return value === undefined ? [] : value.records.slice()
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') return []
    throw new SessionCreateError('ledger-unreadable', `the dispatch ledger ${ledgerPath} exists but could not be read (${reasonOf(error)}).`)
  }
}

/** 台账修剪上限：去重后的会话数（2026-12-02 用户口径「超过 100 条默认直接修剪」）。 */
export const LEDGER_MAX_SESSIONS = 100
/** deadline 估算（suggestDeadlineSeconds）最少要 5 条有效样本；修剪永不许把样本剪穿这个下限。 */
export const LEDGER_MIN_DEADLINE_SAMPLES = 5

/**
 * 台账修剪：去重后的会话数超过上限时，整份重写为「最新 100 个会话、每会话一条（最新记录）」，原子写（tmp+rename）。
 * 三重保护：
 *   ① 回执账（同目录 receipt-outbox.json）还引用着的会话不丢——每条回执都要能对应到台账派送行；
 *   ② 修剪后 deadline 有效样本（dispatchedAt+notifiedAt）不足下限时，从更旧的会话里补收含样本者；
 *   ③ 读不出回执账时按「无引用」处理（fail-open）：修剪或读失败都不许拖垮派送主链路。
 */
export async function trimLedger(
  ledgerPath: string,
  options: { maxSessions?: number; minDeadlineSamples?: number } = {},
): Promise<{ outcome: 'trimmed' | 'skipped'; sessions: number }> {
  // 待写的标记行必须先落盘：否则重写之后它们会被追加回来，把已剪掉的会话又写回台账。
  await flushPendingMarks(ledgerPath)
  return withLedgerLock(ledgerPath, () => trimLedgerLocked(ledgerPath, options))
}

/** 修剪主体：调用方必须已经持有该台账的写锁（appendDispatch 与公开的 trimLedger 都从这里进）。 */
async function trimLedgerLocked(
  ledgerPath: string,
  options: { maxSessions?: number; minDeadlineSamples?: number } = {},
): Promise<{ outcome: 'trimmed' | 'skipped'; sessions: number }> {
  const maxSessions = options.maxSessions ?? LEDGER_MAX_SESSIONS
  const minSamples = options.minDeadlineSamples ?? LEDGER_MIN_DEADLINE_SAMPLES
  const records = await readLedger(ledgerPath)
  if (records.length === 0) return { outcome: 'skipped', sessions: 0 }
  const hasSample = (record: DispatchRecord): boolean => {
    const from = Number(record.dispatchedAt)
    const to = Number(record.notifiedAt)
    return Number.isFinite(from) && Number.isFinite(to) && to > from
  }
  const outboxPath = defaultOutboxPath(process.env, homedir(), ledgerPath)
  let protectedIds = new Set<string>()
  try {
    // 回执账落点与运行时同一套解析：DSH_SESSION_CREATE_OUTBOX 覆盖时也要找到真正的账，否则引用保护会静默失效。
    protectedIds = new Set((await readOutbox(outboxPath)).map(entry => entry.sessionId))
  } catch {
    /* 回执账读不出来就不做引用保护：修剪是维护动作，不许连累派送。 */
  }
  // 无需修剪（会话数没超上限）就不动文件：追加式写入的零成本常态。
  // 只按会话数判：样本不足不构成重写理由 —— 未超限时重写会把追加式日志压扁，破坏 append-only。
  if (records.length <= maxSessions) {
    return { outcome: 'skipped', sessions: records.length }
  }
  // readLedger 升序（最旧在前），反转即从新到旧。
  const ordered = [...records].reverse()
  const keep = new Set<string>()
  for (const record of ordered) {
    if (keep.size >= maxSessions) break
    keep.add(record.sessionId)
  }
  for (const record of ordered) {
    if (protectedIds.has(record.sessionId)) keep.add(record.sessionId)
  }
  const sampleCount = (): number => records.filter(record => keep.has(record.sessionId) && hasSample(record)).length
  for (const record of ordered) {
    if (sampleCount() >= minSamples) break
    if (hasSample(record)) keep.add(record.sessionId)
  }
  const keptRecords = records.filter(record => keep.has(record.sessionId))
  const text = keptRecords.map(record => JSON.stringify(record)).join('\n') + '\n'
  await mkdir(dirname(ledgerPath), { recursive: true })
  const tmp = ledgerPath + '.' + process.pid + '.tmp'
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, ledgerPath)
  // rename 换 ino：重写后重新 stat 装槽，下一次读直接命中这份 keptRecords。
  const keptValue: LedgerSlotValue = { records: keptRecords, index: new Map(keptRecords.map(record => [record.sessionId, record])) }
  await installSlot(LEDGER_SLOT, ledgerPath, keptValue, Buffer.byteLength(text))
  // 修剪丢掉的欠回执行在台账里再没有这一单：运行期 deliver 恒 pending，只会空转到认输，补一条 record-gone 终态账。
  // 台账重写已先行完成，补账失败只出一行声；幂等键（receiptId=sessionId@dispatchedAt）保证后续修剪可补。
  const owes = records.filter(record =>
    !keep.has(record.sessionId) && !Number.isFinite(record.notifiedAt) &&
    (record.dispatcherSessionId ?? '') !== '' && record.dispatcherSessionId !== record.sessionId,
  )
  if (owes.length > 0 && ((process.env[RECEIPT_OUTBOX_DISABLE_ENV] ?? '').trim() !== '1')) {
    const closedAt = Date.now()
    const closed: ReceiptEntry[] = owes.map(record => ({
      receiptId: receiptIdOf(record.sessionId, record.dispatchedAt),
      sessionId: record.sessionId,
      headSeq: record.dispatchedAt,
      dispatcherSessionId: record.dispatcherSessionId,
      ...(record.returnTo === undefined ? {} : { returnTo: record.returnTo }),
      mark: '',
      endTime: record.dispatchedAt,
      status: 'abandoned',
      attempts: 0,
      createdAt: closedAt,
      closedAt,
      abandonedReason: 'record-gone',
    }))
    const settle = (entries: ReceiptEntry[], entry: ReceiptEntry): ReceiptEntry[] =>
      enqueueEntry(closeEntry(entries, entry.sessionId, { status: 'abandoned', abandonedReason: 'superseded', closedAt }, { keep: entry.receiptId }), entry)
    try {
      await mutateOutbox(outboxPath, entries => closed.reduce(settle, entries), closedAt)
    } catch (error) {
      console.warn(`[dsbot-session-create] ${closed.length} record-gone receipt(s) for trimmed ledger rows could not be written to the receipt outbox (${reasonOf(error)}).`)
    }
  }
  return { outcome: 'trimmed', sessions: keptRecords.length }
}

/**
 * 记下「这个会话读到第几号事件了」。返回是否找到了这条记录。
 *
 * **追加式**（2026-11-05 改，多会话并发缺陷）：读台账找出这一单，
 * 把带上新字段的整条记录追加到文件末尾，不重写整份文件。`readLedger` 按 sessionId 去重、
 * 以后出现的那条为准，所以追加天然被解析成最新状态；也不再产生临时文件与改名失败留下的孤儿。
 */
export async function markRead(ledgerPath: string, sessionId: string, seq: number, at: number = Date.now()): Promise<boolean> {
  // 一次 stat（命中缓存）找到记录；没有记录就是没有，不读第二遍。
  await readLedger(ledgerPath)
  const slot = peekSlot<LedgerSlotValue>(LEDGER_SLOT, ledgerPath)
  const record = slot?.index.get(sessionId)
  if (slot === undefined || record === undefined) return false
  queueMark(ledgerPath, slot, { ...record, lastReadSeq: seq, lastReadAt: at })
  return true
}

/** 记一条待落盘的标记：就地替换槽里的记录，再进合并队列（同会话后写覆盖前写）。 */
function queueMark(ledgerPath: string, slot: LedgerSlotValue, record: DispatchRecord): void {
  putRecordInSlot(slot, record)
  let queue = pendingMarks.get(ledgerPath)
  if (queue === undefined) {
    queue = new Map()
    pendingMarks.set(ledgerPath, queue)
  }
  queue.set(record.sessionId, record)
  armLedgerTick(ledgerPath)
}

/**
 * 记下「这个会话在这一段静默期已经回过执了」（与 markRead 同为追加式写入）。
 * 同一实例内的重复投递由内存集合挡住，这一项管的是**跨实例/重启后**的幂等，也是事后可审计的凭据。
 */
export async function markNotified(ledgerPath: string, sessionId: string, at: number = Date.now()): Promise<boolean> {
  await readLedger(ledgerPath)
  const slot = peekSlot<LedgerSlotValue>(LEDGER_SLOT, ledgerPath)
  const record = slot?.index.get(sessionId)
  if (slot === undefined || record === undefined) return false
  queueMark(ledgerPath, slot, { ...record, notifiedAt: at })
  return true
}

// ---------------------------------------------------------------------------
// 会话读回：用会话 ID 取回该会话的转写（用户 2026-10-26 要求）
// ---------------------------------------------------------------------------

export type TranscriptMessage = { role: 'user' | 'assistant'; text: string; seq: number; time: number }
export type TranscriptStatus = 'not-started' | 'running' | 'idle'
export type RenderedTranscript = {
  status: TranscriptStatus
  /** 页里见到的最大的 turn 号（没有 turn/start 就是 undefined）。 */
  turn?: number
  /** 页里见到的最大的事件 seq。 */
  headSeq: number
  messages: TranscriptMessage[]
}

type AnyEvent = { type?: string; seq?: number; time?: number; data?: Record<string, unknown> }

// 只取 text 块，丢掉 reasoning / tool-call —— 与 ds-bot 的 textOf（src/host/text.js:14）同口径。
function blockText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: string; text: string } => {
      const b = block as { type?: unknown; text?: unknown } | null
      return b?.type === 'text' && typeof b.text === 'string'
    })
    .map(block => block.text)
    .join('\n')
    .trim()
}

function clipText(text: string): string {
  if (text.length <= MESSAGE_CLIP) return text
  return `${text.slice(0, MESSAGE_CLIP)}… (cut; ${text.length} characters in all)`
}

/**
 * 把宿主 page 里的事件渲染成「谁说了什么 + 这轮跑完没有」。
 * 纯函数，事件形状按真实会话存储实测（见 docs §十一 的取证表）：
 *   turn/start {turn} · turn/end {turn, reason} · user/message {content, source:{kind}} ·
 *   assistant/message {message:{content:[{type:'text',text}]}}
 */
export function renderTranscript(events: unknown[]): RenderedTranscript {
  let turn: number | undefined
  let headSeq = 0
  const ended = new Set<number>()
  const messages: TranscriptMessage[] = []
  for (const raw of events) {
    const event = raw as AnyEvent | null
    if (event === null || typeof event !== 'object') continue
    if (typeof event.seq === 'number' && Number.isInteger(event.seq)) headSeq = Math.max(headSeq, event.seq)
    if (event.type === 'turn/start') {
      const n = event.data?.turn
      if (typeof n === 'number' && Number.isInteger(n)) turn = n
      continue
    }
    if (event.type === 'turn/end') {
      const n = event.data?.turn
      if (typeof n === 'number' && Number.isInteger(n)) ended.add(n)
      continue
    }
    if (event.type === 'user/message') {
      // 只有真人输入算「任务内容」：handoff 便条、群聊转发等不是。
      const source = event.data?.source as { kind?: unknown } | undefined
      if (source?.kind !== 'user') continue
      const text = blockText(event.data?.content)
      if (text === '') continue
      messages.push({ role: 'user', text: clipText(text), seq: event.seq ?? 0, time: event.time ?? 0 })
      continue
    }
    if (event.type === 'assistant/message') {
      const message = event.data?.message as { content?: unknown } | undefined
      const text = blockText(message?.content)
      if (text === '') continue
      messages.push({ role: 'assistant', text: clipText(text), seq: event.seq ?? 0, time: event.time ?? 0 })
    }
  }
  const status: TranscriptStatus = turn === undefined ? 'not-started' : ended.has(turn) ? 'idle' : 'running'
  return { status, turn, headSeq, messages }
}

export type ReadArgs = { sessionId?: string; last?: number }
export type Transcript = RenderedTranscript & {
  sessionId: string
  /** 状态是宿主直给（host）还是从事件推出来的（transcript）——不许把推断说成宿主结论。 */
  statusFrom: 'host' | 'transcript'
  title?: string
  placement?: string
  dispatchedAt?: number
  /** 上次读到的位置（台账），没记过就没有。 */
  lastReadSeq?: number
  /** 比上次多出来的事件数；没记过上次位置就没有。 */
  newEvents?: number
  /** 更早的事件还在（把 last 调大或再读一次能取到）。 */
  hasMore: boolean
  /** 与台账有关的失败原因：台账读不出来（读会话本身没受影响），或读到了但记不上。 */
  ledgerError?: string
}

/**
 * 按会话 ID 取回转写。**ID 必填**（2026-11-05 改）：
 * 允许缺省时它会去读台账最后一条派送，多会话并发下读到的是别人刚派的那一单（跨会话串台），
 * 所以缺省不再兜底、直接拒绝。
 */
export async function readSessionIn(
  ctx: HostCtx,
  args: ReadArgs = {},
  opts: { ledger?: string; signal?: AbortSignal; timeoutMs?: number; markRead?: boolean } = {},
): Promise<Transcript> {
  const missing = preflightRead(ctx)
  if (missing.length > 0) {
    throw new SessionCreateError('host-missing', `this harness cannot read a Session's history: it is missing ${missing.join(', ')}.`)
  }

  const ledgerPath = opts.ledger ?? defaultLedgerPath()
  const sessionId = (args.sessionId ?? '').trim()
  if (sessionId === '') {
    throw new SessionCreateError('no-session', 'give a session id: sessionId is required and cannot be omitted.')
  }
  let fromLedger: DispatchRecord | undefined
  let ledgerError: string | undefined
  // 台账只是附加信息（标题 / 落位 / 派送时刻）：它读不出来不该挡住读会话本身，
  // 但也**不许静默**——如实记下原因，随结果一起带出去（Truth-Guard 闸门二退回 2）。
  try {
    fromLedger = (await readLedger(ledgerPath)).find(record => record.sessionId === sessionId)
  } catch (error) {
    ledgerError = reasonOf(error)
  }

  const controller = ctx.sessionController as NonNullable<HostCtx['sessionController']>
  const resolved = await controller.resolveAgent?.(sessionId)
  if (!resolved || 'error' in resolved || resolved.agent?.session === undefined || resolved.agent.session === null) {
    throw new SessionCreateError('session-unknown', `no Session "${sessionId}" is known to this harness${resolved?.error?.message ? ` (${resolved.error.message})` : ''}.`)
  }
  const seq = Number(resolved.agent.session.seq)
  if (!Number.isFinite(seq)) {
    // 拿不到 seq 就不知道读到哪里截止（ds-bot 同样用 seq-1 当 throughSeq，parts.js:1289）。
    throw new SessionCreateError('session-no-seq', `the harness gave no sequence number for Session "${sessionId}"; nothing was read.`)
  }

  const last = clamp(args.last ?? MESSAGES_DEFAULT, 1, MESSAGES_MAX)
  let page: SessionPage | undefined
  try {
    page = await controller.page?.(
      { address: { kind: 'session', sessionId }, throughSeq: seq - 1, maxMessages: last },
      opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? HISTORY_TIMEOUT_MS),
    )
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new SessionCreateError('read-failed', `the harness would not give Session "${sessionId}" back (${reason}).`)
  }
  if (page === undefined) {
    throw new SessionCreateError('read-failed', `the harness returned nothing for Session "${sessionId}".`)
  }

  const rendered = renderTranscript((page.records ?? []).map(record => record?.event))
  // 会话的「头」是 seq-1：seq 是下一个待分配号（ds-bot 用 seq-1 当 throughSeq，同前）。
  const headSeq = Math.max(seq - 1, rendered.headSeq)
  const newEvents = fromLedger?.lastReadSeq === undefined ? undefined : Math.max(0, headSeq - fromLedger.lastReadSeq)
  // 宿主直给的状态优先于「看事件推到哪」：前者是宿主的登记，后者是推断（且翻页会把早期事件截掉）。
  const hostStatus = resolved.agent?.status
  const status: TranscriptStatus = hostStatus === 'running' ? 'running' : hostStatus === 'idle' ? 'idle' : rendered.status
  const statusFrom: 'host' | 'transcript' = hostStatus === 'running' || hostStatus === 'idle' ? 'host' : 'transcript'

  // 台账这一轮读不出来时（ledgerError 已记下），不再试写：同一原因必然再失败，只会把报错刷两遍。
  if (opts.markRead !== false && ledgerError === undefined) {
    try {
      await markRead(ledgerPath, sessionId, headSeq)
    } catch (error) {
      ledgerError = reasonOf(error)
    }
  }

  return {
    ...rendered,
    status,
    statusFrom,
    headSeq,
    sessionId,
    hasMore: page.hasMore === true,
    ...(fromLedger?.title === undefined ? {} : { title: fromLedger.title }),
    ...(fromLedger?.placement === undefined ? {} : { placement: fromLedger.placement }),
    ...(fromLedger?.dispatchedAt === undefined ? {} : { dispatchedAt: fromLedger.dispatchedAt }),
    ...(fromLedger?.lastReadSeq === undefined ? {} : { lastReadSeq: fromLedger.lastReadSeq }),
    ...(newEvents === undefined ? {} : { newEvents }),
    ...(ledgerError === undefined ? {} : { ledgerError }),
  }
}

// ---------------------------------------------------------------------------
// 给已存在的会话补一条消息（2026-10-28 加，用户要求）
//
// 通道就是**派送与完成回执已经在用的那一条**：宿主 `sessionController.prompt`。
// 2026-11-02 用户要求「补充信息的那个应该是直接插队发送，我现在还是排队发送」→ 补话走
// `mode:'steer'`（宿主 `agent.steer(message)`：插进**正在跑的**那一轮，下一步就读到），
// 不再走 `mode:'queue'`（`agent.followup(message)`：排到当前轮结束之后才看）。
// 宿主自身实现里的两处先例（逐字引用；来源是宿主运行态产物，不在本仓）：
//   `if (request.mode === "steer") agent.steer(message); else agent.followup(message);`
//   `if (request.action.kind === "steer" && (target !== "next-turn" || agent.status !== "running")) throw new RemoteError("session/steer-unavailable", …)`
// 说明 steer 只对**还在跑**的会话成立——正是本函数下面那条 idle 拒投判据的理由。
// 另两处生产先例：①本插件 createSessionIn 用同一条通道投新会话的第一条（mode:'queue'，新会话还没跑）；
// ②ds-bot 0.2.3 `src/host/channel.js:422` 的 'send' 分支对**已存在**的 Bot 会话调的也是同一个方法。
// 所以这里不新造旁路，只把这条现成通道开成一个工具。
// ---------------------------------------------------------------------------

export type MessageArgs = { sessionId?: string; message?: string }
export type MessageResult = {
  sessionId: string
  /** 台账里记过的标题 / 落位，便于认人；台账里没有这一单就没有。 */
  title?: string
  placement?: string
  /** 台账读不出来时的原因；不影响投递，但要如实带出去。 */
  ledgerError?: string
  /**
   * 投递那一刻目标会话的宿主状态。`running` = 还在跑，这条补话进的是在飞的那一轮；
   * `unreported` = 宿主没报状态，只能当它还在跑（要如实告诉调用方）。
   * 宿主报 `idle` 的情况不会走到这里——那种投递在闸门处就被拒了。
   */
  targetState: 'running' | 'unreported'
}

// 补话只需要两项能力，不该被建会话所需的其余服务连坐。
export function preflightMessage(ctx: HostCtx): string[] {
  const missing: string[] = []
  if (typeof ctx?.sessionController?.resolveAgent !== 'function') missing.push('sessionController.resolveAgent')
  if (typeof ctx?.sessionController?.prompt !== 'function') missing.push('sessionController.prompt')
  return missing
}

export function validateMessage(args: MessageArgs): { sessionId: string; message: string } {
  const sessionId = (args?.sessionId ?? '').trim()
  const message = (args?.message ?? '').trim()
  if (sessionId === '') throw new SessionCreateError('missing-session-id', 'a sessionId is required; nothing was sent.')
  if (message === '') throw new SessionCreateError('missing-message', 'a message is required; nothing was sent.')
  return { sessionId, message }
}

/**
 * 往一个**已经存在**的会话里再投一条消息。不建会话、不改会话状态。
 *
 * 投递前先 resolveAgent：宿主认不出的会话 id 必须在这里就拒绝，
 * 不能把「什么都没投进去」说成「投好了」（fail-closed，与 readSessionIn 同一判据）。
 */
export async function messageSessionIn(
  ctx: HostCtx,
  args: MessageArgs = {},
  opts: { ledger?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<MessageResult> {
  const missing = preflightMessage(ctx)
  if (missing.length > 0) {
    throw new SessionCreateError('host-missing', `this harness cannot send into a Session: it is missing ${missing.join(', ')}. Nothing was sent.`)
  }
  const { sessionId, message } = validateMessage(args)
  const controller = ctx.sessionController as NonNullable<HostCtx['sessionController']>

  // 台账只是附加信息（标题 / 落位）：读不出来不该挡住投递，但也不许静默。
  const ledgerPath = opts.ledger ?? defaultLedgerPath()
  let title: string | undefined
  let placement: string | undefined
  let ledgerError: string | undefined
  let record: DispatchRecord | undefined
  try {
    record = (await readLedger(ledgerPath)).find(entry => entry.sessionId === sessionId)
    title = record?.title
    placement = record?.placement
  } catch (error) {
    ledgerError = reasonOf(error)
  }

  const resolved = await controller.resolveAgent?.(sessionId)
  if (!resolved || 'error' in resolved || resolved.agent?.session === undefined || resolved.agent.session === null) {
    throw new SessionCreateError('session-unknown', `no Session "${sessionId}" is known to this harness${resolved?.error?.message ? ` (${resolved.error.message})` : ''}; nothing was sent.`)
  }

  // running 还是「这一轮在跑」，补话用 steer 插进当前回合。
  // idle 表示宿主报这一轮停下了。不管末条有没有终态标记、台账里在不在途，
  // 一律用 queue 把调用方原话排回这条会话接着做，不另开会话、不重放整段历史。
  // 终态标记只决定这一轮要不要向派活方发回执，不决定会话能不能继续；
  // 这里只看宿主状态，不替调用方判断这条消息的语义。
  const hostStatus = resolved.agent?.status
  let mode: 'steer' | 'queue' = 'steer'
  if (hostStatus === 'idle') {
    mode = 'queue'
  }
  const targetState: 'running' | 'unreported' = hostStatus === 'running' ? 'running' : 'unreported'

  let outcome: unknown
  try {
    outcome = await controller.prompt?.(
      {
        requestId: randomUUID(),
        sessionId,
        mode,
        content: [{ type: 'text', text: message }],
      },
      opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? MESSAGE_TIMEOUT_MS),
    )
  } catch (error) {
    throw new SessionCreateError('message-failed', `the message did not go into Session "${sessionId}" (${reasonOf(error)}); nothing was delivered.`)
  }
  // 宿主明确回 false = 拒收。其余（true / undefined / 认不出的形状）按已受理处理，
  // 但对外只说「已插进正在跑的那一轮」（mode:'steer'），不说「它看过了」——后者只有读回才能证明。
  // 宿主在「这一轮已经收口」时会抛 session/agent-busy 或 session/steer-unavailable：
  // 那种情况走下面 message-failed 分支如实报错，不假装投进去了。
  if (outcome === false) {
    throw new SessionCreateError('message-refused', `the harness refused the message for Session "${sessionId}"; nothing was delivered.`)
  }

  return { sessionId, targetState, ...(title === undefined ? {} : { title }), ...(placement === undefined ? {} : { placement }), ...(ledgerError === undefined ? {} : { ledgerError }) }
}

export type DispatchLine = {
  record: DispatchRecord
  status?: TranscriptStatus
  headSeq?: number
  newEvents?: number
  /** 读这一条失败时的原因（台账本身仍在）。 */
  error?: string
}

/**
 * 台账 + 每一条此刻的状态：哪几条跑完了、哪几条有新内容。最新的排最前。
 *
 * **默认按调用方隔离**（2026-11-05 改，多会话并发缺陷）：
 * 传了 `exec` 且没传 `all: true` 时，只列当前调用方自己派出去的单子；
 * 没有调用方上下文（直接调 core）或显式 `all: true` 时才列全量（管理审计用）。
 */
export async function listDispatchedIn(
  ctx: HostCtx,
  args: { limit?: number; all?: boolean } = {},
  opts: { ledger?: string; signal?: AbortSignal; timeoutMs?: number; exec?: unknown } = {},
): Promise<{ ledgerPath: string; lines: DispatchLine[] }> {
  const ledgerPath = opts.ledger ?? defaultLedgerPath()
  const limit = clamp(args.limit ?? 5, 1, 20)
  const caller = args.all === true ? undefined : dispatcherSessionOf(opts.exec)
  const records = (await readLedger(ledgerPath))
    .filter(record => caller === undefined || record.dispatcherSessionId === caller)
    .slice(-limit)
    .reverse()
  const lines: DispatchLine[] = []
  for (const record of records) {
    try {
      const transcript = await readSessionIn(ctx, { sessionId: record.sessionId, last: 6 }, { ...opts, ledger: ledgerPath, markRead: false })
      lines.push({
        record,
        status: transcript.status,
        headSeq: transcript.headSeq,
        ...(transcript.newEvents === undefined ? {} : { newEvents: transcript.newEvents }),
      })
    } catch (error) {
      lines.push({ record, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { ledgerPath, lines }
}

export function clamp(value: number, min: number, max: number): number {
  const n = Number.isFinite(value) ? Math.round(value) : min
  return Math.min(Math.max(n, min), max)
}

// 本机时刻，东八区当地实际时间：`YYYY-MM-DD HH:MM:SS`（用户口径，不加 +08:00）。
// 用固定 +08:00 偏移而不是进程本地时区：中国无夏令时，偏移恒等于 8 小时，
// 而宿主的 TZ 不必是 Asia/Shanghai —— 实测 `bun test` 进程里 getHours() 给的就是 UTC 小时，
// 直接用本地时区会把派送时刻显示错 8 小时（本函数是唯一给用户看时刻的地方）。
export const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000

export function stamp(time: number): string {
  if (!Number.isFinite(time) || time <= 0) return '?'
  const d = new Date(time + SHANGHAI_OFFSET_MS)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

// ---------------------------------------------------------------------------
// 会话完成回执：派出去的会话安静下来，主动把回执投回派活人的会话
// （2026-10-28 加；方案与全部行号见 docs/session-callback-mechanism-20261028.md）
//
// 为什么是这套形状：轮询读回要人去问，这里让宿主的事件面替我们盯着——只认台账里
// 本插件派出去的会话，等它安静下来，用插件**自己已有的** controller.prompt
// （mode:'queue'，排到下一轮、不打断当前轮）把一条短回执投给派活人。
// 不 import @deepseek-ai/dsh-llm、不用 createUserMessage、不碰 ctx.sessions.flush：
// 插件的 peerDependencies 只有 cordis 与 dsh-tools，多引一个模块就多一个装不上的可能。
//
// 2026-11-03 收窄投递面（用户口径：派活人只在「整单做完」或「非他拍板不可」时才被打断）：
// ①宿主事件里 `turn/end.reason.kind` 能先否掉一大批——只有 `completed` 进静默窗口，
//   `aborted`（关停/叫停）、`interrupted`（重启掐断）、`error`、`blocked`、`max-tokens`
//   以及认不出的取值一律不投（认不出按不投处理：宁可漏一条，也不投一条假回执）。
// ②剩下「阶段收工」与「整单完成」在事件面上同形，只机械区分得了一种：**它自己还派着活、
//   那些活还没停下来** ⇒ 它是在等它们，不是做完了 ⇒ 不投（`firstBusyChild`）。
// ③其余阶段收工（自己没派人、也没出错，就是这一轮干完了停下）与「整单完成」不可区分，
//   仍由派活方按纪律决定要不要理它——插件不替它猜。
// ④「这一单到底算不算做完」的判定权交给派活方：被派会话在自己**最终答复**里写一个终态标记
//   （`TERMINAL_MARKS` 三个，逐字）。门四只读该会话最后一条 assistant 文本，没有标记一律不投
//   —— 无标记＝「中间收工、还在等自己派的活」，宁可漏一条，也不投一条假回执。
// ---------------------------------------------------------------------------

/** 静默窗口：一轮结束后等这么久仍没有新的一轮，才认定「安静下来了」。 */
export const QUIET_WINDOW_MS = 120_000
/**
 * 唯一会转成回执的收尾原因。2026-11-03 全扫本机会话日志（`<DSH_HOME>/data/sessions/**`，
 * 当日 1,740 份文件、7,851 条 `turn/end`）实测到的取值：`completed` 6,914 / `aborted` 464 /
 * `error` 171 / `blocked` 153 / `interrupted` 121 / `max-tokens` 29。
 * 只有 `completed` 可能是「这一单做完了」或「停在等人拍板」，其余一律不投。
 * 认不出的取值同样不投 —— 宁可漏一条，也不投一条假回执。
 */
export const COMPLETED_REASON = 'completed'
/** 投一条回执是一次宿主调用；10 秒是上限而不是预期耗时。 */
export const NOTIFY_TIMEOUT_MS = 10_000
/**
 * 派活方可以写在最终答复里的终态标记，逐字、大小写敏感。
 * 全角方括号、错拼一律不算标记 ⇒ 走「不投」分支（宁可漏一条，也不投一条假回执）。
 */
export const TERMINAL_MARKS = ['[DISPATCH DONE]', '[NEEDS USER]', '[DISPATCH BLOCKED]'] as const
/** 门四读末条 assistant 文本时向宿主要多少条事件：尾巴上几条足够，不要整篇转写。 */
const LAST_MESSAGE_PAGE = 8

/** 终态标记行允许的**行尾**标点：标记之后只允许空白与这些标点，出现别的文字就不算。 */
const TERMINAL_TRAILING_PUNCT = '.。!！?？,，;；:：'

/**
 * 这段文本**末尾**的终态标记：只认正文末尾，不做全篇子串扫描。
 *
 * 判据（逐条照做，别放宽）：
 *   1. 按行切（`\r?\n`），从后往前找**最后一个非空行**（每行先 trim）；没有非空行 ⇒ `undefined`。
 *   2. 这一行必须以某个标记开头，且标记之后的剩余部分（trim 后）要么为空、要么只由行尾标点
 *      `.。!！?？,，;；:：` 组成，才算命中。
 *   3. 一行同时命中多个标记时按 `TERMINAL_MARKS` 的声明序取先声明者。
 *   4. 其余一律不算：标记出现在正文中间、只是被引文提到、标记前面还有别的文字、标记后面还跟着
 *      别的文字，都不算。实测样本 `session-126369fb-7b6e-47f5-a75b-fa607bc16578` 的末条正文只是
 *      引用了一句「末行恰一个 [DISPATCH DONE]」，旧的全篇子串扫描据此误判成已结束——这一条就是修它。
 * 纯函数；判定输入是该会话最后一条 assistant/message 的 text 块拼接串，不看整篇转写。
 */
export function terminalMarkOf(text: string): string | undefined {
  const lines = text.split(/\r?\n/)
  let last = ''
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (line !== '') {
      last = line
      break
    }
  }
  if (last === '') return undefined
  for (const mark of TERMINAL_MARKS) {
    if (!last.startsWith(mark)) continue
    const rest = last.slice(mark.length).trim()
    if (rest === '' || [...rest].every(char => TERMINAL_TRAILING_PUNCT.includes(char))) return mark
  }
  return undefined
}

/**
 * 门四要的那一段：该会话**最后一条** `assistant/message` 的 text 块拼接串。
 * 直接读 `controller.page` 的原始事件、**不走 renderTranscript** —— 后者过 clipText（:912-915），
 * 会按 MESSAGE_CLIP 截尾，长答复末尾的标记会被截掉（本设计的头号陷阱）。
 * 读不到就返回原因，由 deliver 出声并不投（宁可漏一条，也不投一条假回执）。
 */
async function lastAssistantReply(
  controller: NonNullable<HostCtx['sessionController']>,
  sessionId: string,
  seq: unknown,
): Promise<{ text: string; seq: number } | { error: string }> {
  if (typeof controller.page !== 'function') {
    return { error: 'this harness has no sessionController.page, so its last assistant message cannot be read' }
  }
  const at = Number(seq)
  if (!Number.isFinite(at)) {
    return { error: 'the harness gave no sequence number for it, so its last assistant message cannot be read' }
  }
  let page: SessionPage | undefined
  try {
    // 只要末条 assistant 文本：取尾巴上很少几条事件就够，不用整篇转写。
    page = await controller.page(
      { address: { kind: 'session', sessionId }, throughSeq: at - 1, maxMessages: LAST_MESSAGE_PAGE },
      AbortSignal.timeout(HISTORY_TIMEOUT_MS),
    )
  } catch (error) {
    return { error: `its last assistant message could not be read (${reasonOf(error)})` }
  }
  if (page === undefined) {
    return { error: 'the harness returned nothing for it, so its last assistant message cannot be read' }
  }
  const events = (page.records ?? []).map(record => record?.event)
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index] as AnyEvent | null
    if (event?.type !== 'assistant/message') continue
    const message = event.data?.message as { content?: unknown } | undefined
    const text = blockText(message?.content)
    if (text === '') continue
    // 命中那条消息自己的事件序号：它是这一单终态在会话里的位置，既当账上的去重键尾巴，
    // 也让派活方的 lastReadSeq 能跟它直接比。宿主没给序号时退回 resolveAgent 的头位置下限。
    const messageSeq = Number(event.seq)
    return { text, seq: Number.isFinite(messageSeq) ? messageSeq : Math.max(0, at - 1) }
  }
  return { error: 'no assistant message with text was found among its last events' }
}

/** 只要正文的那一层（门四与回执正文都用它）：导出名与签名保持不变。 */
async function lastAssistantText(
  controller: NonNullable<HostCtx['sessionController']>,
  sessionId: string,
  seq: unknown,
): Promise<{ text: string } | { error: string }> {
  const reply = await lastAssistantReply(controller, sessionId, seq)
  return 'error' in reply ? reply : { text: reply.text }
}

/** 台账里「既有 dispatchedAt 又有 notifiedAt」的有效样本，派活时长（分钟），按台账顺序。 */
export function deadlineSamples(records: DispatchRecord[]): number[] {
  const minutes: number[] = []
  for (const record of records) {
    const from = Number(record.dispatchedAt)
    const to = Number(record.notifiedAt)
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) continue
    minutes.push((to - from) / 60_000)
  }
  return minutes
}

/**
 * 建议的一次性 deadline：近 `window` 条有效样本派活时长的 p95 × 1.2（线性插值，inclusive），
 * 向上取整到分钟，返回秒。有效样本不足 5 条 ⇒ `undefined`（不建议数值，如实说样本不够）。
 * 取 p95 而不是常量：台账是长尾分布，固定 90 分钟只到 p87 左右，约 13% 的正常单会被提前叫醒。
 */
export function suggestDeadlineSeconds(records: DispatchRecord[], window = 30): number | undefined {
  const sample = deadlineSamples(records).slice(-window)
  if (sample.length < 5) return undefined
  const sorted = [...sample].sort((a, b) => a - b)
  const pos = 0.95 * (sorted.length - 1)
  const lo = Math.floor(pos)
  const p95 = sorted[lo] + (pos - lo) * ((sorted[lo + 1] ?? sorted[lo]) - sorted[lo])
  return Math.ceil(p95 * 1.2) * 60
}

/** 事件面上的会话对象：ds-bot 的三处同形监听都只取 `session?.id`。 */
export type NotifySession = { id?: unknown }
export type NotifyEvent = { type?: unknown; data?: { turn?: unknown; reason?: { kind?: unknown } } }

type PendingQuiet = { endTime: number; handle: unknown }

export type NotifierDeps = {
  ledger?: string
  quietMs?: number
  now?: () => number
  setTimer?: (fn: () => void | Promise<void>, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  controllerOf?: () => HostCtx['sessionController'] | undefined
  log?: (line: string) => void
  env?: Record<string, string | undefined>
  home?: string
  botStatePath?: string
  /** 回执待办账的落点，缺省按 `defaultOutboxPath` 从台账目录算（见 `src/outbox.ts`）。 */
  outboxPath?: string
  /** deadline watch 的只读检查间隔，缺省 60 秒。 */
  deadlineCheckMs?: number
  /** 重试退避表，缺省 `RECEIPT_BACKOFF_MS`。 */
  backoffMs?: readonly number[]
  /** 一条账最多试几次，缺省 `RECEIPT_MAX_ATTEMPTS`。 */
  maxAttempts?: number
  /** 进度问询的阈值文件，缺省按台账同目录算（`progress-config.json`）。 */
  progressConfigPath?: string
  /** 进度问询的状态账，缺省按台账同目录算（`progress-inquiry.json`）。 */
  progressStatePath?: string
}

/** 一次投递尝试的结局：投出去了 / 没得投也不用再投 / 还欠着，留给下一次。 */
export type DeliverOutcome = 'delivered' | 'closed' | 'pending'

/** 一次对盘上待办账的清理结果（`reconcile` 的计数）。 */
export type ReconcileReport = { pending: number; delivered: number; closed: number; abandoned: number }

export type DispatchNotifier = {
  /** 宿主事件入口：`ctx.on('session/event', …)` 的两个实参直接喂进来。 */
  onEvent: (session: NotifySession | undefined, event: NotifyEvent | undefined) => Promise<void>
  /**
   * 把盘上「还欠着」的回执再试一遍（宿主启动时调一次；重试定时器到点也走它）。
   */
  reconcile: () => Promise<ReconcileReport>
  /** 测试与诊断用：此刻正被合并静默期的会话。 */
  pending: () => { sessionId: string; endTime: number }[]
  /** 摘掉这个实例排下的所有定时器（静默窗口 + 重试）。不落盘、不改台账。 */
  stop: () => void
}

/**
 * 从工具执行上下文里取派活人的会话 id。ds-bot 的形状是 `exec.agent.session.id`；
 * 取不到就不记 —— 这不是失败，直接调 core 或老宿主本来就没有这个上下文。
 */
export function dispatcherSessionOf(exec: unknown): string | undefined {
  const id = (exec as { agent?: { session?: { id?: unknown } } } | undefined)?.agent?.session?.id
  return typeof id === 'string' && id !== '' ? id : undefined
}

/**
 * 回执正文。**首行**是标题 + 终态标记，派活人一眼认出这是哪一单、要不要理；**第二段**只有
 * 一行结论 + 一个指针：结论取自被派会话最终答复里第一个有内容的行（最多
 * `CONCLUSION_LINE_CLIP` 字符），全文由派活人沿指针用 `read_session_transcript` 自取。
 * 第二段不会退化成空——取不到结论行时至少给出标记本身，派活人永远看得到这一单的结果。
 * 首行永远原样输出、不参与截断：终态标记就在首行，所以任何截断都切不掉它。
 */
export const MAX_RECEIPT_BODY_CHARS = 12000

/** 宿主没给 `reason.kind` 时，结局回执里记的取值。 */
export const ENDING_UNKNOWN = 'unknown'

/** 结局种类原样写进首行与正文，只夹长度、不做映射：宿主将来加新取值也照原样写出来。 */
export function clipEndingKind(kind: string): string {
  const trimmed = kind.trim()
  if (trimmed === '') return ENDING_UNKNOWN
  return trimmed.length <= 40 ? trimmed : trimmed.slice(0, 40)
}

/** 结局回执的首行标签：与 TERMINAL_MARKS 分开，免得与 [DISPATCH BLOCKED] 混淆。 */
export function endingMarkOf(ending: string): string {
  return `[DISPATCH ENDED: ${clipEndingKind(ending)}]`
}

/** 已知结局种类的人话；认不出的取值由 receiptText 走兜底句（原样透出 kind）。 */
const ENDING_SENTENCES: Record<string, string> = {
  aborted: 'the turn was aborted (the user or the host stopped it)',
  interrupted: 'the host restarted while the turn was running, so it never finished',
  error: 'the harness reported an error',
  blocked: 'the turn parked waiting on an approval or an answer',
  'max-tokens': 'the turn ran out of context (max-tokens)',
  [ENDING_UNKNOWN]: 'the host reported no reason at all',
}

/**
 * 台账里已经没有这一单的 deadline watch，最多再查这么多次就以 `record-gone` 关账。
 * 出处：review finding F-12（孤儿 watch 永不收口 ⇒ 退化成常驻 60 秒定时器）。
 * 取值 5 次 × 默认 60 秒检查间隔 ≈ 5 分钟：够跨过台账被重写/轮转造成的瞬时消失，又不至于永远挂着。
 */
export const ORPHAN_WATCH_MAX_CHECKS = 5

export function receiptText(record: { title?: unknown }, sessionId: string, endTime: number, mark: string, turn?: number, reason?: string, conclusion?: string, ending?: string): string {
  const title = typeof record?.title === 'string' && record.title !== '' ? record.title : '(untitled)'
  const last = `turn ${turn === undefined ? '?' : turn}${reason === undefined ? '' : `, reason: ${reason}`}`
  const head = `[Dispatch receipt · ${title}] ${mark} · session ${sessionId} · ended ${stamp(endTime)} (${last})`
  if (ending !== undefined) {
    const kind = clipEndingKind(ending)
    const why = ENDING_SENTENCES[kind] ?? `the host ended the turn with reason "${kind}", which this plugin does not recognize (treated as an abnormal end)`
    const partialLine = firstContentLine(conclusion)
    // 半成品那一行只在「它本身不是终态标记」时才带：防止把别人写的 [DISPATCH DONE] 误读成这次做完了。
    const partial = partialLine === '' || terminalMarkOf(partialLine) !== undefined ? '' : `last output (may be partial): ${clipConclusionLine(partialLine)}`
    const nextSteps = kind === 'blocked'
      ? '这条会话停在等审批或答问：批下来宿主可能自己接着跑，别急着重派；read_session_transcript 取全文。'
      : '结局已终：这条会话不会自己继续——要续跑用 session_message 续投这个会话，或重新派一次；read_session_transcript 取全文。'
    return [
      head,
      `This dispatch did not finish: ${why}. No terminal mark was written for it, so nothing here counts as done.`,
      partial,
      nextSteps,
    ].filter(line => line !== '').join('\n')
  }
  const body = (conclusion ?? '').trim()
  if (body === '') {
    return `${head}\n${mark}`
  }
  if (body.length > MAX_RECEIPT_BODY_CHARS) {
    return `${head}\n${body.slice(0, MAX_RECEIPT_BODY_CHARS)}\n...(truncated, ${body.length} chars total; call read_session_transcript for full text)`
  }
  return `${head}\n${body}`
}

function conclusionLine(conclusion: string | undefined, sessionId: string, mark: string): string {
  const line = firstContentLine(conclusion)
  const text = line === '' ? mark : clipConclusionLine(line)
  return `${text} · session ${sessionId} · read_session_transcript 取全文`
}

/** 取第一个有内容的行：跳过空行与纯代码围栏，去掉行首 markdown 标记（`#`、`-`、`>`、`|` 等）与空白。 */
function firstContentLine(conclusion: string | undefined): string {
  for (const raw of (conclusion ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('```')) continue
    const stripped = line.replace(/^[\s\u3000#>*+\-|]+/, '').trim()
    if (stripped !== '') return stripped
  }
  return ''
}

/** 截到 `CONCLUSION_LINE_CLIP` 以内；被截掉时用省略号收口，保证不超上限。 */
function clipConclusionLine(line: string): string {
  return line.length <= CONCLUSION_LINE_CLIP ? line : `${line.slice(0, CONCLUSION_LINE_CLIP - 1)}…`
}

export function createDispatchNotifier(deps: NotifierDeps = {}): DispatchNotifier {
  const ledgerPath = deps.ledger ?? defaultLedgerPath()
  const quietMs = deps.quietMs ?? QUIET_WINDOW_MS
  const now = deps.now ?? (() => Date.now())
  const setTimer = deps.setTimer ?? ((fn: () => void | Promise<void>, ms: number) => setTimeout(() => { void fn() }, ms))
  const clearTimer = deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const log = deps.log ?? ((line: string) => console.warn(`[dsbot-session-create] ${line}`))

  // 回执待办账：宿主重启后仍然知道欠谁一条回执（`src/outbox.ts`）。读写全程 fail-open ——
  // 盘上出问题只出一行声，进程内的回执照旧投；不许因为记账失败把回执本身也拦下。
  const outboxPath = deps.outboxPath ?? defaultOutboxPath(deps.env ?? process.env, deps.home ?? homedir(), ledgerPath)
  const outboxOff = ((deps.env ?? process.env)[RECEIPT_OUTBOX_DISABLE_ENV] ?? '').trim() === '1'
  const backoff = deps.backoffMs ?? RECEIPT_BACKOFF_MS
  const maxAttempts = deps.maxAttempts ?? RECEIPT_MAX_ATTEMPTS
  const deadlineCheckMs = Math.max(1, deps.deadlineCheckMs ?? 60_000)
  const botStateOpts = { botStatePath: deps.botStatePath, env: deps.env, home: deps.home }

  // 进度问询：阈值只在实例创建时读一次（改文件要重启宿主才生效，与 launch-options.json 同口径），
  // 状态账与台账同目录。阈值文件被判无效（未知键/错类型）时整条扫描旁路，只留一行日志 ——
  // 背景扫描不许对派单主链路有任何否决力（见 `src/config.ts` 的 PROGRESS_CONFIG_FILE 段）。
  const progressConfigPath = deps.progressConfigPath ?? join(dirname(ledgerPath), PROGRESS_CONFIG_FILE)
  const progressStatePath = deps.progressStatePath ?? join(dirname(ledgerPath), PROGRESS_STATE_FILE)
  const progressLoad = loadProgressConfig(progressConfigPath, log)
  const progressOff = progressLoad.disabled
  if (progressOff) log(`the progress scan is off: ${progressLoad.reason}`)
  const progressConfig = progressLoad.config
  // 下一次扫描的绝对时刻，只活在内存里：初值＝实例创建时刻（起来先扫一次），重启后本来就该重新观测。
  let nextScanAt = now()

  const pending = new Map<string, PendingQuiet>()
  // 同一实例内「这一段静默期已经投过」的会话。turn/start 时清掉：新一轮跑完允许再投一条。
  const notified = new Set<string>()
  // 结局账写盘失败时盘上查不到这一张，只能靠进程内记住「这个 receiptId 已经投过」，防止同一次收尾投两遍。
  const endingSent = new Set<string>()
  // 唯一的注入定时器槽：receipt 退避与 deadline 检查共用。一次只排一个，取下一次该醒的最早时刻。
  let retryHandle: unknown
  let retryAt = Number.POSITIVE_INFINITY
  // 记账写盘失败时盘上 attempts 停在旧值，而退避档与上限判定都读盘上值 —— 于是永远首档、上限永不触发。
  // 这份进程内账记「这一单实际试了几次」（绝对次数），判定取 max(盘上值, 本账)；写盘成功即回填并清键。
  const attemptLedger = new Map<string, number>()

  /**
   * 投递串行 lane：一次只跑一条「读 pending 账 → 投 prompt → 写成功标记」的链。
   * 两条重叠的 pass 都会在成功标记落盘之前读到同一条 pending 账，于是各投一次；
   * 宿主只按调用方给的 requestId 去重，而每次尝试都是新的 randomUUID，挡不住第二次。
   */
  let lane: Promise<unknown> = Promise.resolve()

  function attemptsOf(entry: ReceiptEntry): number {
    return Math.max(entry.attempts, attemptLedger.get(entry.receiptId) ?? 0)
  }

  /** 收口账上这一单（还欠着的那些）。盘上失败只出声。 */
  async function closeOutbox(
    sessionId: string,
    patch: ReceiptClosePatch,
    options: { only?: string; keep?: string } = {},
  ): Promise<void> {
    try {
      await mutateOutbox(outboxPath, entries => closeEntry(entries, sessionId, patch, options), now())
    } catch (error) {
      log(`the receipt outbox could not be updated while closing the receipt for ${sessionId} (${reasonOf(error)}).`)
    }
  }

  /**
   * 收口「这一轮」那张回执账。完成账的 receiptId 按终态消息位置生成、结局账按收口时刻生成，
   * 所以不能拿 endTime 现算 id：按盘上 endTime 相符的那条 pending 账定位，再只收它，
   * 免得把同会话后来的 pending 账一起标成 delivered（那一条其实没投出去）。
   */
  async function closeReceiptOfTurn(sessionId: string, endTime: number, patch: ReceiptClosePatch): Promise<void> {
    let only: string | undefined
    try {
      const entries = await readOutbox(outboxPath)
      const mine = entries.filter(
        entry => entry.sessionId === sessionId && kindOf(entry) === 'receipt' && entry.status === 'pending' && entry.endTime === endTime,
      )
      only = mine.reduce<ReceiptEntry | undefined>((best, entry) => (best === undefined || entry.createdAt > best.createdAt ? entry : best), undefined)?.receiptId
    } catch {
      only = undefined
    }
    // 读不出账时按 receiptIdOf 兜一个（多半不命中）：宁可不收口，也不误收别的账。
    await closeOutbox(sessionId, patch, only === undefined ? { only: receiptIdOf(sessionId, endTime) } : { only })
  }

  /**
   * 结局回执的账上幂等：这张账还在（pending）才投；已投/已收口算结清。读不出账时不投，留待下次。
   * 只在账确实写成功时才查这里（`deliver` 的 `endingWritten`）；没写上盘的走进程内那一份。
   */
  async function endingStillOwed(sessionId: string, endTime: number): Promise<'open' | 'closed' | 'unreadable'> {
    if (outboxOff) return 'open'
    try {
      const entries = await readOutbox(outboxPath)
      const mine = entries.find(entry => entry.receiptId === receiptIdOf(sessionId, endTime) && kindOf(entry) === 'receipt')
      return mine !== undefined && mine.status === 'pending' ? 'open' : 'closed'
    } catch {
      return 'unreadable'
    }
  }

  function disarmRetry(): void {
    if (retryHandle !== undefined) {
      clearTimer(retryHandle)
      retryHandle = undefined
    }
    retryAt = Number.POSITIVE_INFINITY
  }

  /**
   * 唯一的定时器槽：只有当 `delay` 比当前已排的等待更短时才重排。
   * 这样 receipt 退避、deadline 检查与进度扫描节拍共用一个注入点，不另起第二个定时器。
   * **收窄（2026-12-20）**：本槽此前等价于「回执账上还欠着时才存在」。现在多了第三类债 ——
   * 台账上还有「无终态」的派单（进度扫描的候选），所以它不再等于「没有欠账就没有定时器」，
   * 而是「三类债全空才摘」（摘除条件见 `armFromOutbox`）。让出的是旧保证的绝对性，
   * 换来的是「在跑但不出活」有确定性节拍可察；账上一单不欠时它照旧摘掉。
   * `retryAt` 存的是**相对 delay**（还要等多久），不是绝对时刻。
   */
  function armRetry(delay: number): void {
    if (!Number.isFinite(delay) || delay < 0) return
    if (retryHandle !== undefined && retryAt <= delay) return
    disarmRetry()
    retryAt = delay
    retryHandle = setTimer(async () => {
      retryHandle = undefined
      retryAt = Number.POSITIVE_INFINITY
      await reconcile()
    }, Math.max(1, delay))
  }

  /**
   * 按盘上三类债算出下一次该醒的时刻：receipt 用退避档，deadline 用最近的检查点，
   * 进度扫描用它自己的节拍（`nextScanAt`）。
   * 三类债全空才摘掉定时器（摘除条件见下）；一类都没有时一次都不 arm。
   */
  async function armFromOutbox(readEntries?: ReceiptEntry[]): Promise<void> {
    // 唤醒点就是节拍检查点：静默窗口到点、结局投递这两条路不经过 reconcileOnce，
    // 少了这一步它们会带着历史值 nextScanAt 去 arm，算出 1ms 的空转定时器。
    // progressTick 幂等（先把 nextScanAt 推到下一拍再扫），同一次 pass 里重复调只是一次比较。
    // **这是本文件里唯一一处 progressTick 调用**：reconcileOnce 两个分支末尾都会走到这里。
    await progressTick()
    let entries: ReceiptEntry[]
    if (readEntries !== undefined) {
      entries = readEntries
    } else {
      try {
        entries = await readOutbox(outboxPath)
      } catch (error) {
        log(`the receipt outbox could not be read, so no retry was scheduled (${reasonOf(error)}).`)
        return
      }
    }
    const owed = pendingOf(entries)
    const deadlines = pendingDeadlines(entries)
    // 第三类债：台账上还有「无终态」的派单（进度扫描的候选）。它不在回执账里，只能读台账判断；
    // 台账读不出来按「这一路不 arm」处理（fail-open），回执与 deadline 两路照常唤醒。
    const progressDebt = progressOff ? false : await hasUnsettledDispatches(entries)
    if (owed.length === 0 && deadlines.length === 0 && !progressDebt) {
      disarmRetry()
      return
    }
    let next = Number.POSITIVE_INFINITY
    if (progressDebt) next = Math.min(next, Math.max(1, nextScanAt - now()))
    const receipts = owed.filter(entry => kindOf(entry) === 'receipt')
    if (receipts.length > 0) {
      const attempts = receipts.reduce((most, entry) => Math.max(most, attemptsOf(entry)), 0)
      next = Math.min(next, retryDelayOf(attempts, backoff))
    }
    if (deadlines.length > 0) {
      const soonestDue = deadlines.reduce((min, entry) => Math.min(min, entry.deadline?.dueAt ?? Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY)
      // 到点之前每 deadlineCheckMs 只读检查一次；已过期就尽快（一个检查间隔）触发。
      next = Math.min(next, Math.max(1, soonestDue - now()), deadlineCheckMs)
    }
    armRetry(next)
  }

  /**
   * 台账上还有没有「无终态」的会话：进度扫描要不要留一路唤醒就看它。
   * 读台账失败只出一行声并当作「没有」—— 这一路只管背景扫描，不许把回执与 deadline 的布线带塌。
   */
  async function hasUnsettledDispatches(receipts: ReceiptEntry[]): Promise<boolean> {
    try {
      const rows = await readLedger(ledgerPath)
      return hasUnsettled({ rows, receipts, state: readProgressState(progressStatePath, { log }) })
    } catch (error) {
      log(`the dispatch ledger could not be read, so the progress scan was not scheduled this round (${reasonOf(error)}).`)
      return false
    }
  }

  /** 到点就跑一次扫描：节拍由 scanMinutes 定，早于节拍连着叫它也不会重复扫。 */
  async function progressTick(): Promise<void> {
    if (progressOff) return
    if (now() < nextScanAt) return
    // 先推进节拍再扫：扫描自己出错也不会把下一次退化成「每次唤醒都扫」。
    nextScanAt = now() + progressConfig.scanMinutes * 60_000
    try {
      await runProgressScan()
    } catch (error) {
      log(`the progress scan failed (${reasonOf(error)}).`)
    }
  }

  /**
   * 一次进度扫描（纯脚本，无模型判断）：采集 → `planScan` 出计划 → 按计划投消息 → 状态账原子落盘。
   * 全链 fail-open：任何一步读不出来都只出一行声，绝不连累回执与 deadline 的既有布线。
   */
  async function runProgressScan(): Promise<void> {
    let rows: DispatchRecord[]
    try {
      rows = await readLedger(ledgerPath)
    } catch (error) {
      log(`the progress scan skipped this round: the dispatch ledger could not be read (${reasonOf(error)}).`)
      return
    }
    let receipts: ReceiptEntry[]
    try {
      receipts = await readOutbox(outboxPath)
    } catch (error) {
      log(`the progress scan skipped this round: the receipt outbox could not be read (${reasonOf(error)}).`)
      return
    }
    const state = readProgressState(progressStatePath, { log })
    const controller = deps.controllerOf?.()
    // 逐会话探一次宿主状态：只看 status 与 session.seq，不读正文（读正文会写台账 lastReadSeq）。
    const probes: Record<string, SessionProbe> = {}
    for (const row of rows) {
      if (probes[row.sessionId] !== undefined) continue
      if (typeof controller?.resolveAgent !== 'function') {
        probes[row.sessionId] = { ok: false, reason: 'this harness has no sessionController.resolveAgent' }
        continue
      }
      const resolved = await resolveQuietly(controller, row.sessionId)
      if (resolved === undefined || resolved.error !== undefined || resolved.agent === undefined) {
        probes[row.sessionId] = { ok: false, reason: 'the harness would not resolve this Session' }
        continue
      }
      const status = typeof resolved.agent.status === 'string' ? resolved.agent.status : undefined
      const rawSeq = Number(resolved.agent.session?.seq)
      const seq = Number.isFinite(rawSeq) ? rawSeq : undefined
      probes[row.sessionId] = { ok: true, ...(status === undefined ? {} : { status }), ...(seq === undefined ? {} : { seq }) }
    }
    // 派单方目标：每个批键只解析一次；Bot 状态整场扫描只读一次（不同派单方再多也不重复读）。
    const dispatchers: Record<string, string> = {}
    const botState = await loadBotState(botStateOpts)
    for (const row of rows) {
      const key = batchKeyOf(row)
      if (key === '' || dispatchers[key] !== undefined) continue
      const target = await resolveDispatcherTarget(row, { ...botStateOpts, botState })
      dispatchers[key] = target.sessionId
    }
    const plan = planScan({ now: now(), config: progressConfig, state, rows, receipts, probes, dispatchers })
    let sent = 0
    for (const send of plan.sends) {
      if (typeof controller?.prompt !== 'function') break
      try {
        await controller.prompt(
          { requestId: send.requestId, sessionId: send.to, mode: 'queue', content: [{ type: 'text', text: send.text }] },
          AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
        )
        sent += 1
      } catch (error) {
        // 投不出去也照旧记戳（requestId 是确定值，重放由宿主去重）：每 30 分钟重投同一条只会变成骚扰。
        log(`the progress ${send.kind} for ${send.to} did not go through (${reasonOf(error)}).`)
      }
    }
    writeProgressState(progressStatePath, plan.nextState, { log })
    log(
      `progress scan: ${plan.candidates} candidate(s), ${plan.settled} settled, ${plan.undecidable} undecidable, ${sent} message(s) sent.`,
    )
  }

  /**
   * 台账读失败与「这一单确实不在台账」是两回事：前者只是一时读不到，不能当成孤儿关账。
   */
  async function lookupRecord(sessionId: string): Promise<{ found: true; record: DispatchRecord } | { found: false; unreadable: boolean }> {
    try {
      const record = (await readLedger(ledgerPath)).find(record => record.sessionId === sessionId)
      return record === undefined ? { found: false, unreadable: false } : { found: true, record }
    } catch (error) {
      log(`the dispatch ledger could not be read, so no delivery decision was made for ${sessionId} (${reasonOf(error)}).`)
      return { found: false, unreadable: true }
    }
  }

  async function recordOf(sessionId: string): Promise<DispatchRecord | undefined> {
    const lookup = await lookupRecord(sessionId)
    return lookup.found ? lookup.record : undefined
  }

  async function resolveQuietly(controller: NonNullable<HostCtx['sessionController']>, sessionId: string): Promise<ResolvedAgent | undefined> {
    try {
      return await controller.resolveAgent?.(sessionId)
    } catch (error) {
      log(`the harness would not resolve the Session ${sessionId} (${reasonOf(error)}).`)
      return undefined
    }
  }

  /**
   * 它自己还派着活吗？台账里 `dispatcherSessionId` 指向它、而此刻宿主报它还没停的子会话，
   * 就是它在等的东西。等的时候这一轮结束不算做完（用户口径：分段派工人不投）。
   * 子会话解析不出来（已被销毁）按「已停」算——那已经不会再来叫醒它了。
   */
  async function firstBusyChild(sessionId: string, controller: NonNullable<HostCtx['sessionController']>): Promise<string | undefined> {
    let children: DispatchRecord[]
    try {
      children = (await readLedger(ledgerPath)).filter(record => record.dispatcherSessionId === sessionId && record.sessionId !== sessionId)
    } catch (error) {
      // 台账彻底读不出来时 recordOf 已经报过并拦下了；这里是两次读之间坏掉，按「没有子会话」放行。
      log(`the dispatch ledger could not be read while checking whether ${sessionId} is still waiting on its own dispatches (${reasonOf(error)}).`)
      return undefined
    }
    for (const child of children) {
      const resolved = await resolveQuietly(controller, child.sessionId)
      if (resolved?.agent === undefined) continue
      if (resolved.agent.status !== 'idle') return child.sessionId
    }
    return undefined
  }

  /**
   * 投一次回执给派活方，并顺带把账上这一单收口。
   * 返回值分三种（见 `DeliverOutcome`）：`pending` 才值得再试 —— 宿主说它还在跑、它自己派的活还没停、
   * 读不到正文、宿主拒收；其余情形要么投成了，要么这一条永远不会成（没有派活方、正文里没有标记），
   * 都在这里把账收掉，免得占着重试的次数。
   */
  async function deliver(
    sessionId: string,
    endTime: number,
    turn: number | undefined,
    reason: string | undefined,
    ending?: string,
    endingWritten: boolean = true,
  ): Promise<DeliverOutcome> {
    const endingKind = ending === undefined ? undefined : clipEndingKind(ending)
    const isEnding = endingKind !== undefined
    const receiptId = receiptIdOf(sessionId, endTime)
    // 结局回执的首行总有 reason 段：宿主没给 reason 就填夹断后的结局种类（unknown）。
    const receiptReason = isEnding ? (reason ?? endingKind) : reason
    // 结局回执的幂等：账落了盘就只认盘上账（已投出/已收口 ⇒ 早就结清；读不出来 ⇒ 留待下次，别重投）；
    // 账都没写成功时盘上查不到这一张，退回进程内那份（只在这次收尾里投一遍）。
    if (isEnding) {
      if (endingSent.has(receiptId)) return 'closed'
      if (endingWritten) {
        const owed = await endingStillOwed(sessionId, endTime)
        if (owed === 'closed') return 'closed'
        if (owed === 'unreadable') {
          log(`${sessionId} ended, but the receipt outbox could not be read; the end-of-turn receipt stays pending.`)
          return 'pending'
        }
      }
    }
    // notified 记的是「这一段静默期已经投过完成回执」：结局回执既不读它，也不写它。
    if (!isEnding && notified.has(sessionId)) return 'closed'
    const record = await recordOf(sessionId)
    if (record === undefined) return 'pending'
    // 幂等（跨实例）：notifiedAt 是上次投递的时刻，落在这一段静默期之内就不再投。
    // 它是完成回执的投递时刻；结局回执不写也不读它（写进去会把 deadline 样本的派活时长拉短）。
    if (!isEnding && typeof record.notifiedAt === 'number' && record.notifiedAt >= endTime) {
      await closeReceiptOfTurn(sessionId, endTime, { status: 'delivered', closedAt: now(), deliveredAt: record.notifiedAt })
      return 'closed'
    }
    const dispatching = await resolveDispatcherTarget(record, botStateOpts)
    let dispatcher = dispatching.sessionId
    let authoritative = dispatching.authoritative
    let botId = dispatching.botId
    if (dispatcher === '') {
      log(`${sessionId} went quiet, but its ledger line has no dispatcherSessionId (it was dispatched before this feature), so no receipt was sent.`)
      await closeReceiptOfTurn(sessionId, endTime, { status: 'abandoned', abandonedReason: 'dispatcher-gone', closedAt: now() })
      return 'closed'
    }
    // 自己派给自己（不该发生）：不投，免得自己把自己叫醒。
    if (dispatcher === sessionId) {
      dispatcher = typeof record.dispatcherSessionId === 'string' ? record.dispatcherSessionId : ''
      authoritative = false
      if (dispatcher === '' || dispatcher === sessionId) {
        await closeReceiptOfTurn(sessionId, endTime, { status: 'abandoned', abandonedReason: 'dispatcher-gone', closedAt: now() })
        return 'closed'
      }
    }
    const controller = deps.controllerOf?.()
    if (typeof controller?.resolveAgent !== 'function' || typeof controller?.prompt !== 'function') {
      log(`${sessionId} went quiet, but this harness has no sessionController.resolveAgent/prompt, so no receipt was sent.`)
      return 'pending'
    }
    // 门二（复核空闲）与门三（还在等自己派的活）只拦完成回执：异常收尾的会话不一定是 idle
    // （blocked 常在等审批、被掐断的会话也可能仍报 running），宿主的 turn/end 比事后状态读更硬。
    const resolved = await resolveQuietly(controller, sessionId)
    if (!isEnding) {
      // 门二（复核空闲）：静默 ≠ 跑完 —— 等人工审批、等用户答问时同样安静。
      // 只认 'idle'，认不出的状态一律不投：宁可漏一条，也不投一条假回执。
      if (resolved?.agent?.status !== 'idle') {
        log(`${sessionId} went quiet, but the harness does not report it idle (status=${shortOf(resolved?.agent?.status)}), so no receipt was sent.`)
        return 'pending'
      }
      // 门三（还在等自己派的活）：阶段收工后派了工人、自己先躺下 —— 不是做完了，不投。
      const waitingOn = await firstBusyChild(sessionId, controller)
      if (waitingOn !== undefined) {
        log(`${sessionId} went quiet, but the Session it dispatched (${waitingOn}) is not idle, so it is waiting rather than finished; no receipt was sent.`)
        return 'pending'
      }
    }
    // 门四（终态标记）：这一轮收工到底算不算「这一单做完」，最懂的是派活方 —— 只有它在最终答复
    // 的**末尾**写了终态标记才算（判定见 terminalMarkOf：只看最后一个非空行）。判定输入是该会话
    // **最后一条** assistant 文本（不是整篇转写，且不过 clipText）；读不到或末尾没有标记一律不投：
    // 宁可漏一条，也不投一条假回执。
    // 同一段文本接着当回执的结论来源（见 receiptText 与 conclusionLine）：回执只带「哪一单」+
    // 一行结论 + 指针，全文不塞进派活人的上下文，由它按指针自取。
    const lastText = await lastAssistantText(controller, sessionId, resolved?.agent?.session?.seq)
    let mark: string
    let conclusion: string | undefined
    if (isEnding) {
      // 异常收尾按定义没有终态标记可读：首行用宿主直报的结局标签；半成品读不到就只丢那一行，
      // 不因为读不到正文把这条结局扣住（结局的事实来自 turn/end，不来自会话的最后一条文本）。
      mark = endingMarkOf(endingKind)
      conclusion = 'error' in lastText ? undefined : lastText.text
    } else {
      if ('error' in lastText) {
        log(`${sessionId} went quiet, but ${lastText.error}; no receipt was sent.`)
        return 'pending'
      }
      const found = terminalMarkOf(lastText.text)
      if (found === undefined) {
        log(`${sessionId} went quiet, but its last message has no terminal mark; receipt withheld (expected one of ${TERMINAL_MARKS.join(' / ')}).`)
        // 这一条不是结论（中间收工）：账上这条永远投不出去，收掉；它下一轮真的收工时再记一条新的。
        await closeReceiptOfTurn(sessionId, endTime, { status: 'abandoned', abandonedReason: 'superseded', closedAt: now() })
        return 'closed'
      }
      mark = found
      conclusion = lastText.text
    }
    // 终态已读免推（只对完成回执）：派活方若在等待期间已读过转录（台账 lastReadSeq >= 终态 headSeq），
    // 说明结论已被派活方拿到，不再往派活方队列里重复塞回执（防提前读后延后重推的双重事故）。
    // 结局回执不套这道门：异常收尾的「结论」是宿主直报的结局，不是被读过的那段正文。
    if (!isEnding) {
      const targetSeq = Number(resolved?.agent?.session?.seq)
      const targetHeadSeq = Number.isFinite(targetSeq) ? Math.max(0, targetSeq - 1) : undefined
      if (typeof record.lastReadSeq === 'number' && targetHeadSeq !== undefined && record.lastReadSeq >= targetHeadSeq) {
        notified.add(sessionId)
        try {
          await markNotified(ledgerPath, sessionId, now())
        } catch (error) {
          log(`the receipt for ${sessionId} was suppressed (already read), but the ledger could not record notifiedAt (${reasonOf(error)}).`)
        }
        log(`${sessionId} completed, but its transcript was already read (lastReadSeq=${record.lastReadSeq} >= headSeq=${targetHeadSeq}); receipt suppressed.`)
        // 派活方自己读到了结论 ⇒ 这一单的债已经清了，账上照 delivered 收口（而不是留着重试）。
        await closeReceiptOfTurn(sessionId, endTime, { status: 'delivered', closedAt: now(), deliveredAt: now() })
        return 'closed'
      }
    }
    // 派活方会话已销毁（被关掉/归档）：没地方投，跳过 —— 这不是错误。
    let target = await resolveQuietly(controller, dispatcher)
    if ((target === undefined || target.error !== undefined || target.agent === undefined) && record.returnTo) {
      try {
        const reResolved = await resolveReturnTo(record.returnTo, { botStatePath: deps.botStatePath, env: deps.env, home: deps.home })
        if (reResolved.sessionId && reResolved.sessionId !== dispatcher) {
          dispatcher = reResolved.sessionId
          // returnTo 解析出的就是 Bot 此刻的会话（D8）⇒ 按权威处理。
          authoritative = true
          if (reResolved.botId !== undefined) botId = reResolved.botId
          target = await resolveQuietly(controller, dispatcher)
        }
      } catch {
        // ignore re-resolve failure
      }
    }
    if (target === undefined || target.error !== undefined || target.agent === undefined) {
      log(`${sessionId} went quiet, but the dispatching Session ${dispatcher} is gone, so there is nowhere to send the receipt.`)
      await closeReceiptOfTurn(sessionId, endTime, { status: 'abandoned', abandonedReason: 'dispatcher-gone', closedAt: now() })
      return 'closed'
    }
    if (!authoritative && dispatching.botKnown) {
      // 非权威目标：只投一次，账上留 delivered-to-ghost，债继续挂着重试（D4/D5）。
      let ghostId: string | undefined
      let alreadyDelivered = false
      try {
        const entries = await readOutbox(outboxPath)
        const mine = entries.filter(entry => entry.sessionId === sessionId && kindOf(entry) === 'receipt' && entry.status === 'pending')
        const newest = mine.reduce<ReceiptEntry | undefined>(
          (best, entry) =>
            best === undefined || entry.endTime > best.endTime || (entry.endTime === best.endTime && entry.createdAt > best.createdAt)
              ? entry
              : best,
          undefined,
        )
        if (newest !== undefined) {
          ghostId = newest.receiptId
          alreadyDelivered = newest.deliveredTo === dispatcher && typeof newest.ghostDeliveredAt === 'number'
        }
      } catch (error) {
        log(`the receipt outbox could not be read before deciding whether to re-send the receipt for ${sessionId} (${reasonOf(error)}).`)
      }
      if (alreadyDelivered) return 'pending'
      try {
        await controller.prompt(
          {
            requestId: receiptIdOf(sessionId, endTime),
            sessionId: dispatcher,
            mode: 'queue',
            content: [{ type: 'text', text: receiptText(record, sessionId, endTime, mark, turn, receiptReason, conclusion, endingKind) }],
          },
          AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
        )
      } catch (error) {
        log(`the receipt for ${sessionId} did not go through (${reasonOf(error)}); the next turn to end will try again.`)
        return 'pending'
      }
      log(`the receipt for ${sessionId} went to ${dispatcher}, which is not ${botLabelOf(botId, dispatching.botName)}'s current Session; the debt stays pending (delivered-to-ghost).`)
      if (ghostId !== undefined) {
        try {
          await mutateOutbox(
            outboxPath,
            entries =>
              entries.map(entry =>
                entry.receiptId === ghostId && entry.status === 'pending'
                  ? {
                      ...entry,
                      deliveredTo: dispatcher,
                      ghostDeliveredAt: now(),
                      ...(botId === undefined ? {} : { dispatcherBotId: botId }),
                    }
                  : entry,
              ),
            now(),
          )
        } catch (error) {
          log(`the receipt outbox could not record the ghost delivery for ${sessionId} (${reasonOf(error)}).`)
        }
      }
      return 'pending'
    }
    try {
      await controller.prompt(
        {
          requestId: receiptIdOf(sessionId, endTime),
          sessionId: dispatcher,
          mode: 'queue', // 回执是给派活人的旁路通报：排到下一轮，不去打断他手头正在跑的那一轮
          content: [{ type: 'text', text: receiptText(record, sessionId, endTime, mark, turn, receiptReason, conclusion, endingKind) }],
        },
        AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
      )
    } catch (error) {
      log(`the receipt for ${sessionId} did not go through (${reasonOf(error)}); the next turn to end will try again.`)
      return 'pending'
    }
    // notified 与 notifiedAt 只属于完成回执：结局回执不写它们（notifiedAt 会给 deadline 样本掺短时长）。
    if (!isEnding) {
      notified.add(sessionId)
      try {
        await markNotified(ledgerPath, sessionId, now())
      } catch (error) {
        log(`the receipt for ${sessionId} was delivered, but the ledger could not record notifiedAt (${reasonOf(error)}).`)
      }
    }
    if (dispatcher !== record.dispatcherSessionId) {
      log(`the receipt for ${sessionId} was re-addressed from ${record.dispatcherSessionId} to ${dispatcher} (Bot ${botLabelOf(botId, dispatching.botName)} rotated its Session).`)
    }
    log(`receipt for ${sessionId} delivered to the dispatching Session ${dispatcher}.`)
    // 只收这一张：收口点都走 closeReceiptOfTurn，同会话里后来的 pending 账不会被连带标成 delivered。
    await closeReceiptOfTurn(sessionId, endTime, {
      status: 'delivered',
      closedAt: now(),
      deliveredAt: endTime,
      deliveredTo: dispatcher,
      ...(botId === undefined ? {} : { dispatcherBotId: botId }),
    })
    if (isEnding) endingSent.add(receiptId)
    return 'delivered'
  }

  /** 收 deadline watch（只收 deadlineId 那条）。盘上失败只出声。 */
  async function closeWatch(
    sessionId: string,
    patch: { status: 'delivered' | 'abandoned'; closedAt: number; abandonedReason?: ReceiptAbandonReason } = { status: 'delivered', closedAt: now() },
  ): Promise<void> {
    try {
      await mutateOutbox(outboxPath, entries => closeDeadline(entries, sessionId, patch), now())
    } catch (error) {
      log(`the deadline watch for ${sessionId} could not be closed on the receipt outbox (${reasonOf(error)}).`)
    }
  }

  /**
   * 有界收口：台账里已经没有这一单（不是读失败），或宿主已经解析不出这个会话（会话文件被清掉）。
   * 两种情形都没有标题、也没有可以叫醒的派活方，它唯一还能等的是「那一行重新出现 / 会话重新可解析」。
   * 给有限次检查（每次一个检查间隔）就关账：否则它会变成一个永远续排的 60 秒定时器，账上这条 pending 也永不出清。
   */
  async function settleOrphanWatch(entry: ReceiptEntry, cause: 'record-missing' | 'session-gone' = 'record-missing'): Promise<'closed' | 'pending'> {
    const attempts = attemptsOf(entry)
    // 这一次检查本身就是第 attempts + 1 次：查满 ORPHAN_WATCH_MAX_CHECKS 次仍看不到这一单 / 解析不出这个会话就收账，
    // 否则这条 watch 永远续排，退化成一条只为孤儿账活着的定时器。
    // 定时器本身此刻未必只装着它：进度扫描的候选也算债（见 `armFromOutbox` 的三条件）。
    if (attempts + 1 >= ORPHAN_WATCH_MAX_CHECKS) {
      log(
        cause === 'session-gone'
          ? `the deadline watch for ${entry.sessionId} still cannot resolve its Session after ${attempts + 1} checks; closing it (record-gone).`
          : `the deadline watch for ${entry.sessionId} has no line on the dispatch ledger after ${attempts + 1} checks; closing it (record-gone).`,
      )
      await closeWatch(entry.sessionId, { status: 'abandoned', closedAt: now(), abandonedReason: 'record-gone' })
      return 'closed'
    }
    attemptLedger.set(entry.receiptId, attempts + 1)
    try {
      await mutateOutbox(
        outboxPath,
        entries =>
          entries.map(item =>
            item.receiptId === entry.receiptId && item.status === 'pending'
              ? { ...item, attempts: Math.max(item.attempts, attempts + 1), lastAttemptAt: now() }
              : item,
          ),
        now(),
      )
      attemptLedger.delete(entry.receiptId)
    } catch (writeError) {
      log(`the receipt outbox could not record the orphan check for ${entry.sessionId} (${reasonOf(writeError)}); the attempt count is kept in memory.`)
    }
    return 'pending'
  }

  /**
   * deadline watch 的每次只读检查（到期升级除外）：
   * ① 台账已 notifiedAt 或同会话 receipt 已收口 → 收掉 watch；
   * ② 未到 dueAt → 续排（先判它：watch 每 deadlineCheckMs 查一次，提前 resolveAgent 会把宿主会话存储拖进全目录扫描）；
   * ③ 宿主报它还在跑（非 idle / 自己派的活没停）→ 续排，不打扰；
   * ④ 到了 dueAt 仍未收口 → 向派活方投一次「超时请人介入」，标 escalated 并关闭；投不出去按退避重试（复用 maxAttempts 上限）。
   * 到期后宿主解析不出这个会话（会话文件已不在）→ 按孤儿同一口径有限次收口（record-gone），不空转。
   * 台账里已经没有这一单（且不是读失败）→ 走 settleOrphanWatch，有限次后以 record-gone 关账。
   * 返回 closed = watch 已终态；escalated = 本次把人叫醒了；pending = 还要再查。
   */
  async function checkDeadline(entry: ReceiptEntry): Promise<'closed' | 'escalated' | 'pending'> {
    const sessionId = entry.sessionId
    const lookup = await lookupRecord(sessionId)
    if (!lookup.found) {
      // 读失败不能判成孤儿：那只是一时读不到，watch 照旧等着（不累加次数）。
      if (lookup.unreadable) return 'pending'
      return settleOrphanWatch(entry)
    }
    const record = lookup.record
    if (typeof record.notifiedAt === 'number') {
      await closeWatch(sessionId, { status: 'delivered', closedAt: now() })
      return 'closed'
    }
    // receipt 侧已经收口（无论投出还是放弃）⇒ watch 没有存在的意义了；一条 receipt 都还没有时
    // 不收 —— 那正是「永远不会有人来补回执」的情形，到期就该叫人。
    try {
      const entries = await readOutbox(outboxPath)
      const receiptClosed = entries.some(entry2 => entry2.sessionId === sessionId && kindOf(entry2) === 'receipt' && entry2.status !== 'pending')
      if (receiptClosed) {
        await closeWatch(sessionId, { status: 'delivered', closedAt: now() })
        return 'closed'
      }
    } catch (error) {
      log(`the receipt outbox could not be read while checking the deadline watch for ${sessionId} (${reasonOf(error)}).`)
      return 'pending'
    }
    // 未到 dueAt 之前只读账，不碰宿主：pending watch 每 deadlineCheckMs 查一次，提前 resolveAgent（firstBusyChild 里还有一次）
    // 会把宿主会话存储拖进 stat→findLog 全目录扫描，主进程单核跑满（2026-12-22 的 CPU 放大事故）。
    const dueAt = entry.deadline?.dueAt ?? Number.POSITIVE_INFINITY
    if (now() < dueAt) return 'pending'
    const controller = deps.controllerOf?.()
    if (typeof controller?.resolveAgent !== 'function' || typeof controller?.prompt !== 'function') return 'pending'
    const resolved = await resolveQuietly(controller, sessionId)
    // 宿主解析不出来 = 这个会话在盘上已经没了（实盘 2026-12-18 的旧账就是这种）：不能当「还在跑」，
    // 否则每 deadlineCheckMs 都 resolveAgent 一次、且永远 pending。按孤儿同一口径有限次收口。
    if (resolved === undefined || resolved.error !== undefined || resolved.agent === undefined) {
      return settleOrphanWatch(entry, 'session-gone')
    }
    if (resolved.agent.status !== 'idle') return 'pending'
    // 只有确认 idle 才看它自己派的活；非 idle 时多解析子会话只是白烧 CPU。
    const waitingOn = await firstBusyChild(sessionId, controller)
    if (waitingOn !== undefined) return 'pending'

    // 到期升级：向派活方（缺派活方 id 时沿 returnTo 找）投一次请人介入。
    const dispatching = await resolveDispatcherTarget(record, botStateOpts)
    let dispatcher = dispatching.sessionId
    let authoritative = dispatching.authoritative
    let botId = dispatching.botId
    if ((dispatcher === '' || !authoritative) && record.returnTo) {
      try {
        const reResolved = await resolveReturnTo(record.returnTo, { botStatePath: deps.botStatePath, env: deps.env, home: deps.home })
        if (reResolved.sessionId !== '') {
          dispatcher = reResolved.sessionId
          authoritative = true
          if (reResolved.botId !== undefined) botId = reResolved.botId
        }
      } catch {
        // ignore re-resolve failure
      }
    }
    if (dispatcher === '' || dispatcher === sessionId) {
      await closeWatch(sessionId, { status: 'abandoned', closedAt: now(), abandonedReason: 'dispatcher-gone' })
      return 'closed'
    }
    if (!authoritative && dispatching.botKnown) {
      // deadline 的目的是叫人介入：投给死会话既没人读、又会把它叫醒（D7）。不投、不关 watch，计次。
      const attempts = attemptsOf(entry)
      if (attempts >= maxAttempts) {
        log(`the deadline escalation for ${sessionId} kept having no authoritative target; giving up (dispatcher-gone).`)
        await closeWatch(sessionId, { status: 'abandoned', closedAt: now(), abandonedReason: 'dispatcher-gone' })
        return 'closed'
      }
      log(`the deadline escalation for ${sessionId} cannot be addressed: ${botLabelOf(botId, dispatching.botName)}'s current Session is unknown; the watch stays pending (${attempts + 1}/${maxAttempts}).`)
      attemptLedger.set(entry.receiptId, attempts + 1)
      try {
        await mutateOutbox(
          outboxPath,
          entries =>
            entries.map(item =>
              item.receiptId === entry.receiptId && item.status === 'pending'
                ? { ...item, attempts: Math.max(item.attempts, attempts + 1), lastAttemptAt: now() }
                : item,
            ),
          now(),
        )
        attemptLedger.delete(entry.receiptId)
      } catch (writeError) {
        log(`the receipt outbox could not record the deadline check for ${sessionId} (${reasonOf(writeError)}); the attempt count is kept in memory.`)
      }
      return 'pending'
    }
    let target = await resolveQuietly(controller, dispatcher)
    if (target === undefined || target.error !== undefined || target.agent === undefined) {
      await closeWatch(sessionId, { status: 'abandoned', closedAt: now(), abandonedReason: 'dispatcher-gone' })
      return 'closed'
    }
    const overdueMinutes = Math.max(0, Math.round((now() - dueAt) / 60_000))
    const text = `[Dispatch deadline · ${typeof record.title === 'string' && record.title !== '' ? record.title : '(untitled)'}] session ${sessionId} · due ${stamp(dueAt)} (${overdueMinutes} min overdue)\nNo terminal receipt yet. 超时请人介入：read_session_transcript 看它卡在哪，或手动收口。`
    try {
      await controller.prompt(
        { requestId: randomUUID(), sessionId: dispatcher, mode: 'queue', content: [{ type: 'text', text }] },
        AbortSignal.timeout(NOTIFY_TIMEOUT_MS),
      )
    } catch (error) {
      log(`the deadline escalation for ${sessionId} did not go through (${reasonOf(error)}); it will retry with backoff.`)
      const attempts = attemptsOf(entry)
      if (attempts >= maxAttempts) {
        log(`the deadline escalation for ${sessionId} was retried ${attempts} times without going through; giving up (max-attempts).`)
        await closeWatch(sessionId, { status: 'abandoned', closedAt: now(), abandonedReason: 'max-attempts' })
        return 'closed'
      }
      attemptLedger.set(entry.receiptId, attempts + 1)
      try {
        await mutateOutbox(
          outboxPath,
          entries =>
            entries.map(item =>
              item.receiptId === entry.receiptId && item.status === 'pending'
                ? { ...item, attempts: Math.max(item.attempts, attempts + 1), lastAttemptAt: now() }
                : item,
            ),
          now(),
        )
        attemptLedger.delete(entry.receiptId)
      } catch (writeError) {
        log(`the receipt outbox could not record the deadline retry for ${sessionId} (${reasonOf(writeError)}); the attempt count is kept in memory.`)
      }
      return 'pending'
    }
    log(`deadline escalation for ${sessionId} delivered to the dispatching Session ${dispatcher}.`)
    try {
      await mutateOutbox(
        outboxPath,
        entries =>
          entries.map(item =>
            item.receiptId === entry.receiptId && item.status === 'pending'
              ? { ...item, status: 'delivered', closedAt: now(), deliveredTo: dispatcher, deadline: { ...(item.deadline ?? { dueAt, intervalMs: deadlineCheckMs }), escalated: true } }
              : item,
          ),
        now(),
      )
    } catch (error) {
      log(`the deadline watch for ${sessionId} could not be marked escalated on the receipt outbox (${reasonOf(error)}).`)
    }
    return 'escalated'
  }

  /** 记废：当场写入一条 abandoned 收口账（不进静默窗口、不投递），同时把这一单还挂着的旧账顶掉。 */
  async function writeClosedReceipt(
    sessionId: string,
    dispatcher: string,
    returnTo: string | undefined,
    terminalKey: number,
    endTime: number,
    abandonedReason: ReceiptAbandonReason,
    turn: number | undefined,
    reason: string | undefined,
  ): Promise<void> {
    const entry: ReceiptEntry = {
      receiptId: receiptIdOf(sessionId, terminalKey),
      sessionId,
      headSeq: terminalKey,
      dispatcherSessionId: dispatcher,
      ...(returnTo === undefined ? {} : { returnTo }),
      mark: '',
      ...(turn === undefined ? {} : { turn }),
      ...(reason === undefined ? {} : { reason }),
      endTime,
      status: 'abandoned',
      attempts: 0,
      createdAt: endTime,
      closedAt: endTime,
      abandonedReason,
    }
    try {
      await mutateOutbox(
        outboxPath,
        entries => {
          // 记废是这一单的最新结论：之前还没投出去的 pending 账被它顶掉。
          const kept = closeEntry(entries, sessionId, { status: 'abandoned', abandonedReason: 'superseded', closedAt: endTime }, { keep: entry.receiptId })
          return enqueueEntry(kept, entry)
        },
        now(),
      )
    } catch (error) {
      log(`the closed receipt for ${sessionId} could not be written to the receipt outbox (${reasonOf(error)}).`)
    }
  }

  /**
   * 收工那一刻把这一单的结论写进盘上账 —— 记账放在 turn/end，不放进 deliver：
   * 静默窗口还没到就重启、或当场被掐断，账上这条债仍然在，下次启动 `reconcile()` 会补投。
   * 门与 deliver 同源（台账白名单、有派活方、不是自己派给自己）；能配对的每一单收口都留记录：
   * 有终态标记 ⇒ pending（等投），completed 无标记 / 读不到正文 ⇒ 当场记废。
   * 非正常收尾不在这里：那条走 `captureEnding`（结局回执）。
   */
  async function capture(sessionId: string, turn: number | undefined, reason: string | undefined, endTime: number): Promise<void> {
    if (outboxOff) return
    const record = await recordOf(sessionId)
    if (record === undefined) return
    const dispatcher = record.dispatcherSessionId
    if (dispatcher === undefined || dispatcher === '' || dispatcher === sessionId) return
    // 配对口径（2026-12-02「有出必有回，有借必有贷」）：能配对到台账行、有派活方的每一单收口，
    // 都要有一条明确记录——有终态标记 ⇒ pending（等投），无标记 ⇒ 当场记废。
    const controller = deps.controllerOf?.()
    if (typeof controller?.resolveAgent !== 'function' || typeof controller.page !== 'function') {
      log(`${sessionId} finished, but this host cannot read a session's reply; the receipt is written as abandoned (unreadable).`)
      await writeClosedReceipt(sessionId, dispatcher, record.returnTo, endTime, endTime, 'unreadable', turn, reason)
      return
    }
    const resolved = await resolveQuietly(controller, sessionId)
    const reply = await lastAssistantReply(controller, sessionId, resolved?.agent?.session?.seq)
    if ('error' in reply) {
      log(`${sessionId} finished, but ${reply.error}; the receipt is written as abandoned (unreadable).`)
      await writeClosedReceipt(sessionId, dispatcher, record.returnTo, endTime, endTime, 'unreadable', turn, reason)
      return
    }
    const mark = terminalMarkOf(reply.text)
    if (mark === undefined) {
      log(`${sessionId} finished, but its last message has no terminal mark; the receipt is written as abandoned (no-mark), expected one of ${TERMINAL_MARKS.join(' / ')}.`)
      await writeClosedReceipt(sessionId, dispatcher, record.returnTo, reply.seq, endTime, 'no-mark', turn, reason)
      return
    }
    const entry: ReceiptEntry = {
      receiptId: receiptIdOf(sessionId, reply.seq),
      sessionId,
      headSeq: reply.seq,
      dispatcherSessionId: dispatcher,
      ...(record.dispatcherBotId === undefined ? {} : { dispatcherBotId: record.dispatcherBotId }),
      ...(record.returnTo === undefined ? {} : { returnTo: record.returnTo }),
      mark,
      ...(turn === undefined ? {} : { turn }),
      ...(reason === undefined ? {} : { reason }),
      endTime,
      status: 'pending',
      attempts: 0,
      createdAt: endTime,
    }
    try {
      await mutateOutbox(
        outboxPath,
        entries => {
          // 新的终态顶掉这一单还没投出去的旧账：旧账的结论已经被这一轮取代。
          const kept = closeEntry(entries, sessionId, { status: 'abandoned', abandonedReason: 'superseded', closedAt: endTime }, { keep: entry.receiptId })
          return enqueueEntry(kept, entry)
        },
        now(),
      )
    } catch (error) {
      log(`the receipt for ${sessionId} could not be written to the receipt outbox (${reasonOf(error)}); it will only be delivered while this host keeps running.`)
    }
  }

  /**
   * 异常收尾的结局账：宿主直报的 reason 就是这一单的结论，不读正文、不判终态标记、不写 `writeClosedReceipt`。
   * 写盘是 await 的：宿主可能正在关停，账落了盘才谈得上重启后 `reconcile()` 补投。
   * 返回「这张账有没有落盘」：落盘成功才谈得上盘上幂等；写不进去的只能靠进程内那份防重复。
   */
  async function captureEnding(sessionId: string, turn: number | undefined, reason: string | undefined, endTime: number): Promise<boolean> {
    if (outboxOff) return false
    const record = await recordOf(sessionId)
    if (record === undefined) {
      log(`${sessionId} ended abnormally, but this plugin keeps no dispatch record for it; no end-of-turn receipt.`)
      return false
    }
    const dispatcher = record.dispatcherSessionId
    if (dispatcher === undefined || dispatcher === '' || dispatcher === sessionId) {
      log(`${sessionId} ended abnormally, but its ledger line has no dispatcher; no end-of-turn receipt.`)
      return false
    }
    const ending = clipEndingKind(typeof reason === 'string' ? reason : '')
    const entry: ReceiptEntry = {
      receiptId: receiptIdOf(sessionId, endTime),
      sessionId,
      // 没有终态消息可指，headSeq 放收口时刻（与 receiptId 保持唯一）。
      headSeq: endTime,
      dispatcherSessionId: dispatcher,
      ...(record.dispatcherBotId === undefined ? {} : { dispatcherBotId: record.dispatcherBotId }),
      ...(record.returnTo === undefined ? {} : { returnTo: record.returnTo }),
      mark: '',
      ...(turn === undefined ? {} : { turn }),
      ...(reason === undefined ? {} : { reason }),
      ending,
      endTime,
      status: 'pending',
      attempts: 0,
      createdAt: endTime,
    }
    try {
      await mutateOutbox(
        outboxPath,
        entries => {
          // 同一单在同一时刻只欠一条最新结局：之前还没投出去的旧账被这一条顶掉。
          const kept = closeEntry(entries, sessionId, { status: 'abandoned', abandonedReason: 'superseded', closedAt: endTime }, { keep: entry.receiptId })
          return enqueueEntry(kept, entry)
        },
        now(),
      )
      return true
    } catch (error) {
      log(`the end-of-turn receipt for ${sessionId} could not be written to the receipt outbox (${reasonOf(error)}); it will only be delivered while this host keeps running.`)
      return false
    }
  }

  /**
   * 把盘上还欠着的回执再试一遍：宿主启动时一次（`installDispatchNotify` 挂完监听就调），
   * 以及重试定时器到点。同一单只认最新那条；欠太多次的按 `maxAttempts` 认输并收口。
   * 每次仍欠着就再排一个定时器 —— 「还欠着」现在有三类：回执账上的 pending、deadline watch、
   * 台账上还没有终态的派单（进度扫描的候选）；三类全空才摘掉，任一类在场就续排（见 `armFromOutbox`）。
   * 进度扫描也挂在这条 lane 上：到 `nextScanAt` 就先扫一遍，再重排。
   */
  async function reconcileOnce(): Promise<ReconcileReport> {
    const report: ReconcileReport = { pending: 0, delivered: 0, closed: 0, abandoned: 0 }
    let entries: ReceiptEntry[]
    let owed: ReceiptEntry[]
    try {
      entries = await readOutbox(outboxPath)
      owed = pendingOf(entries)
    } catch (error) {
      log(`the receipt outbox could not be read, so no deferred receipt was retried (${reasonOf(error)}).`)
      return report
    }
    if (owed.length === 0) {
      attemptLedger.clear()
      // 回执账空不等于账上没债：进度扫描有自己的节拍，台账上还有未收口的派单就得醒（见 armFromOutbox）。
      // 已读回的 entries 直接传下去：同一次 pass 不再读第二遍回执账。
      await armFromOutbox(entries)
      return report
    }
    // 盘上已经不欠的（已投出、已关闭）不留账，防跨单累积。
    const owing = new Set(owed.map(entry => entry.receiptId))
    for (const receiptId of [...attemptLedger.keys()]) {
      if (!owing.has(receiptId)) attemptLedger.delete(receiptId)
    }
    // 同一单只投最新的一条（看账时刻更晚，其次入账时刻更晚）——只看 receipt，别把 deadline watch 也卷进来。
    // 结局账的 headSeq 就是它自己的收口时刻（与完成账不同单位），tie-break 只比同单位的 createdAt。
    const receipts = owed.filter(entry => kindOf(entry) === 'receipt')
    const newest = new Map<string, ReceiptEntry>()
    for (const entry of receipts) {
      const current = newest.get(entry.sessionId)
      if (current === undefined || entry.endTime > current.endTime || (entry.endTime === current.endTime && entry.createdAt > current.createdAt)) {
        newest.set(entry.sessionId, entry)
      }
    }
    for (const [sessionId, entry] of newest) {
      try {
        await mutateOutbox(
          outboxPath,
          entries =>
            entries.map(item =>
              item.sessionId === sessionId && item.status === 'pending' && kindOf(item) === 'receipt' && item.receiptId !== entry.receiptId
                ? { ...item, status: 'abandoned', abandonedReason: 'superseded', closedAt: now() }
                : item,
            ),
          now(),
        )
      } catch (error) {
        log(`the receipt outbox could not be pruned while retrying the receipt for ${sessionId} (${reasonOf(error)}).`)
      }
      const attempts = attemptsOf(entry)
      if (attempts >= maxAttempts) {
        log(`the receipt for ${sessionId} was retried ${attempts} times without going through; giving up (max-attempts).`)
        await closeOutbox(sessionId, { status: 'abandoned', abandonedReason: 'max-attempts', closedAt: now() }, { only: entry.receiptId })
        report.abandoned += 1
        continue
      }
      const outcome = await deliver(sessionId, entry.endTime, entry.turn, entry.reason, entry.ending)
      if (outcome === 'delivered') report.delivered += 1
      else if (outcome === 'closed') report.closed += 1
      else {
        report.pending += 1
        const attemptAt = now()
        const next = attemptsOf(entry) + 1
        attemptLedger.set(entry.receiptId, next)
        try {
          await mutateOutbox(
            outboxPath,
            entries =>
              entries.map(item =>
                item.receiptId === entry.receiptId && item.status === 'pending'
                  ? { ...item, attempts: Math.max(item.attempts, next), lastAttemptAt: attemptAt }
                  : item,
              ),
            attemptAt,
          )
          attemptLedger.delete(entry.receiptId)
        } catch (error) {
          log(`the receipt outbox could not record retry ${next} for ${sessionId} (${reasonOf(error)}); the attempt count is kept in memory.`)
        }
      }
    }
    // deadline watch 分支：每次到点只读检查；到期未收口才升级叫人。
    for (const entry of pendingDeadlines(owed)) {
      try {
        const outcome = await checkDeadline(entry)
        if (outcome === 'escalated') report.delivered += 1
        else if (outcome === 'closed') report.closed += 1
        else report.pending += 1
      } catch (error) {
        log(`the deadline watch for ${entry.sessionId} could not be checked (${reasonOf(error)}).`)
        report.pending += 1
      }
    }
    await armFromOutbox()
    return report
  }

  /**
   * 排队执行：后一个任务在前一个任务整条链（含写盘）落地后才开始。
   * 串行而非「在跑就早退」：早退会丢掉「这一轮跑完还有人要跑」的事实，串行链天然补跑下一轮。
   */
  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = lane.then(task, task)
    lane = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  function reconcile(): Promise<ReconcileReport> {
    return serialize(reconcileOnce)
  }

  async function handle(session: NotifySession | undefined, event: NotifyEvent | undefined): Promise<void> {
    // 形状照抄 ds-bot 的同形监听（resume.js:179-185、turns.js:366-373）：先认 id，再认事件。
    const sessionId = typeof session?.id === 'string' ? session.id : undefined
    if (sessionId === undefined || sessionId === '') return
    const type = event?.type
    if (type !== 'turn/start' && type !== 'turn/end') return
    // 白名单（必须）：这个事件面是全宿主的。ds-bot 有一道
    // `if (!rt.isBotSession(id) && !rt.roomOf(id)) return`（turns.js:369）的守门，
    // 本插件拿不到、也不该依赖 ds-bot 的私有运行时 rt —— 同一道门由台账承担：
    // 台账里只有本插件亲手 create 出来的工作区/文件夹会话，Bot 聊天会话与群会话从不入账。
    const record = await recordOf(sessionId)
    if (record === undefined) return
    if (type === 'turn/start') {
      // 新一轮开跑：这一段静默期作废，等它再安静下来才重新计。
      const previous = pending.get(sessionId)
      if (previous !== undefined) {
        clearTimer(previous.handle)
        pending.delete(sessionId)
      }
      notified.delete(sessionId)
      return
    }
    const reason = typeof event?.data?.reason?.kind === 'string' ? event.data.reason.kind : undefined
    const turn = typeof event?.data?.turn === 'number' ? event.data.turn : undefined
    // 门一（假回执 + 不该打扰）：只有正常收尾才可能是「这一单做完了」或「停在等人拍板」。
    // 宿主关停时每个 turn 都以 aborted 收尾（resume.js:205-209 专跳这一支），用户手动叫停
    // 也是 aborted（turns.js:602/615/632）；重启掐断是 interrupted；模型/工具出错是 error；
    // 另有 blocked 与 max-tokens。认不出的取值同 undefined 一样按「不是正常收尾」处理。
    if (reason !== COMPLETED_REASON) {
      // 记结局（2026-12-02 配对口径「有出必有回，有借必有贷」）：非正常收尾也是一次明确的收口，
      // 宿主直报的 reason 就是这一单的结论——记一条结局账再当场投一次，不等静默窗口。
      const previous = pending.get(sessionId)
      if (previous !== undefined) clearTimer(previous.handle)
      pending.delete(sessionId)
      notified.delete(sessionId)
      const endTime = now()
      // 这一单的结局就是宿主直报的 reason（缺失按 unknown），判完就不再重算。
      const ending = clipEndingKind(reason ?? '')
      log(`${sessionId} ended turn ${turn === undefined ? '?' : turn} with reason ${shortOf(reason)}; it is an abnormal end (${ending}), handled as an end-of-turn receipt.`)
      // 先落盘再投：宿主可能正在关停，账落了盘才谈得上重启后补投。
      const written = await captureEnding(sessionId, turn, reason, endTime)
      await serialize(async () => {
        // 投不出去（还欠着）就排一次退避重试，与完成回执同一条路——否则这条结局只能等下次宿主启动的 reconcile 补投。
        const outcome = await deliver(sessionId, endTime, turn, reason, ending, written)
        if (outcome === 'pending') await armFromOutbox()
      })
      return
    }
    const previous = pending.get(sessionId)
    if (previous !== undefined) clearTimer(previous.handle)
    const endTime = now()
    const handle = setTimer(() => {
      pending.delete(sessionId)
      // 与 reconcile 共用同一条 lane：静默窗口到点的投递不能和一次对账 pass 同时读同一条 pending 账。
      return serialize(async () => {
        // 投不出去（还欠着）就排一次重试，退避档按账上 attempts 取 —— 不再投了就摘掉定时器。
        const outcome = await deliver(sessionId, endTime, turn, reason)
        if (outcome === 'pending') await armFromOutbox()
      })
    }, quietMs)
    pending.set(sessionId, { endTime, handle })
    // 记账（不 await：宿主事件面不该被一次读盘拖住）。它失败只影响重启后能不能补投，不影响本次投递。
    void capture(sessionId, turn, reason, endTime)
  }

  return {
    async onEvent(session, event) {
      try {
        await handle(session, event)
      } catch (error) {
        // 监听器住在一个没人接返回值的宿主事件面上：异常不许穿透，也不许静默。
        log(`a session event could not be handled (${reasonOf(error)}).`)
      }
    },
    reconcile,
    stop() {
      for (const quiet of pending.values()) clearTimer(quiet.handle)
      pending.clear()
      disarmRetry()
    },
    pending: () => [...pending.entries()].map(([sessionId, quiet]) => ({ sessionId, endTime: quiet.endTime })),
  }
}

/**
 * 把完成回执挂上宿主事件面。宿主 ctx 没有 `on` 时如实报一句并返回 undefined
 * （另外三个工具照常工作）—— 不静默降级，也不因此连累 preflight。
 * 挂完监听立刻补投一次盘上欠着的回执：宿主重启后派活方该收到的那条，靠的就是这一步。
 */
export function installDispatchNotify(
  ctx: HostCtx,
  opts: Pick<NotifierDeps, 'quietMs' | 'ledger' | 'botStatePath' | 'progressConfigPath' | 'progressStatePath'> = {},
): DispatchNotifier | undefined {
  const on = ctx?.on
  if (typeof on !== 'function') {
    console.warn('[dsbot-session-create] this harness context has no `on`, so a Session that finishes cannot report back by itself; read_session_transcript still works.')
    return undefined
  }
  const notifier = createDispatchNotifier({ ...opts, controllerOf: () => resolveServices(ctx).sessionController })
  on.call(ctx, 'session/event', (session: unknown, event: unknown) => {
    void notifier.onEvent(session as NotifySession, event as NotifyEvent)
  })
  // 上一个宿主欠下的回执：账在盘上，这个进程没有内存记忆也认得出（src/outbox.ts）。
  void notifier.reconcile()
  return notifier
}
