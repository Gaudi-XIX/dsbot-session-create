// preset 声明面：能力标签（或工具名）→ 提供它的插件模块名（任一命中即满足）。
//
// 数据出处：宿主安装件里 `dsh/node_modules/@deepseek-ai/dsh-web-app/presets/<id>.patch.yml`
// 的插件声明（2026-12-16 从本机 DSH 0.3.0 安装件逐条核对，五份原件另存 test/fixtures/presets/）。
// 不把能力判定做成「宿主工具注册表查询」：本插件在建会话之前就要判断，那时新会话还没起来，
// 没有第二套工具面可查；声明面是宿主唯一已承诺、开着也能读的东西（见 loadPresetDocuments 的注释）。
export const SURFACE_MODULES: Record<string, string[]> = {
  files: ['@deepseek-ai/dsh-tool-fs'],
  edit: ['@deepseek-ai/dsh-tool-fs'],
  write: ['@deepseek-ai/dsh-tool-fs'],
  search: ['@deepseek-ai/dsh-tool-fs-search'],
  bash: ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-bash-persistent', '@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-pwsh-persistent'],
  subagent: ['@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control'],
  workflow: ['@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc'],
  skill: ['@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-skill-filesystem'],
  web: ['@deepseek-ai/dsh-tool-web'],
  document: ['@deepseek-ai/dsh-tool-document'],
  cordis: ['@deepseek-ai/dsh-tool-cordis', '@deepseek-ai/dsh-tool-registry-ptc'],
  plugins: ['@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools'],
  todo: ['@deepseek-ai/dsh-tool-todo'],
  jobs: ['@deepseek-ai/dsh-tool-jobs'],
  schedule: ['@deepseek-ai/dsh-tool-schedule'],
  present: ['@deepseek-ai/dsh-tool-present'],
  ask: ['@deepseek-ai/dsh-tool-ask-user'],
  plan: ['@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-tool-registry-ptc'],
  // MCP 工具不属 preset 声明面（任何内置档都没有 @deepseek-ai/dsh-mcp-client 一行，它们挂在
  // profile 层）。这个标签只为让报错点名同一个事实，不假装某档装了它。
  mcp: ['@deepseek-ai/dsh-mcp-client'],
}

// 工具名（`create_session` 的 requires 里可以直写的那种）→ 提供该工具的模块。
// 与 SURFACE_MODULES 分开：能力标签是「这活要什么」，工具名是「这活点名要哪个工具」。
export const TOOL_MODULES: Record<string, string[]> = {
  read: ['@deepseek-ai/dsh-tool-fs'],
  write: ['@deepseek-ai/dsh-tool-fs'],
  edit: ['@deepseek-ai/dsh-tool-fs'],
  glob: ['@deepseek-ai/dsh-tool-fs-search'],
  grep: ['@deepseek-ai/dsh-tool-fs-search'],
  bash: ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-bash-persistent', '@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-pwsh-persistent'],
  task: ['@deepseek-ai/dsh-tool-subagent'],
  subagent: ['@deepseek-ai/dsh-tool-subagent'],
  web_search: ['@deepseek-ai/dsh-tool-web'],
  web_fetch: ['@deepseek-ai/dsh-tool-web'],
  cordis_inspect: ['@deepseek-ai/dsh-tool-cordis'],
  todo: ['@deepseek-ai/dsh-tool-todo'],
  job_list: ['@deepseek-ai/dsh-tool-jobs'],
  schedule_view: ['@deepseek-ai/dsh-tool-schedule'],
  present: ['@deepseek-ai/dsh-tool-present'],
  ask_user_question: ['@deepseek-ai/dsh-tool-ask-user'],
}

// 三个 MCP 连接（本机 profile 层：magpie-search / context7 / wechat）。工具名形如
// `mcp__<连接>__<工具>`，不属任何档的声明面；写进 requires 就按「这一档没声明它」判缺，
// 报错文案给出「MCP 走 profile 层、任何档都缺，要么去掉这项、要么换掉 MCP 依赖」的出路。
export const MCP_PREFIX = 'mcp__'

export type PresetDocument = {
  id: string
  description?: string
  builtin?: boolean
  /** 声明里的插件清单；宿主没给出（读不到声明文本）时为 undefined。 */
  plugins?: { id?: string; name?: string }[]
}

export type RequiredSurfaceResult = {
  capabilities: string[]
  /** 既不是能力标签/工具名，也不是 `@scope/pkg` 或 `mcp__*` 的条目。 */
  unknown: string[]
}

export function parseRequired(required: string[]): RequiredSurfaceResult {
  const capabilities: string[] = []
  const unknown: string[] = []
  for (const raw of required) {
    const entry = raw.trim()
    if (entry === '') continue
    if (isKnownSurface(entry) || entry.startsWith('@') || entry.startsWith(MCP_PREFIX)) {
      capabilities.push(entry)
      continue
    }
    unknown.push(entry)
  }
  return { capabilities, unknown }
}

function isKnownSurface(entry: string): boolean {
  return Object.prototype.hasOwnProperty.call(SURFACE_MODULES, entry)
    || Object.prototype.hasOwnProperty.call(TOOL_MODULES, entry)
}

// 一个能力标签（或工具名）在该档声明面里命中吗。包名按「声明里以该包名为前缀的模块」算命中：
// 声明里写 `@deepseek-ai/dsh-plugin-manager/tools`，要求 `@deepseek-ai/dsh-plugin-manager`
// 应当成立——同一个包的子路径入口。MCP 工具名一律判缺失（理由见 MCP_PREFIX 注释）。
export function hitsSurface(entry: string, declaredNames: string[]): boolean {
  if (entry.startsWith(MCP_PREFIX)) return false
  const candidates = SURFACE_MODULES[entry] ?? TOOL_MODULES[entry]
  if (candidates !== undefined) return declaredNames.some((name) => candidates.includes(name))
  return declaredNames.some((name) => name === entry || name.startsWith(`${entry}/`))
}

export function missingSurfaces(required: string[], declaredNames: string[]): string[] {
  return parseRequired(required).capabilities.filter((entry) => !hitsSurface(entry, declaredNames))
}

// 从 agent 预设注册表（`ctx.agentPresets`）读出原始文档清单。
//
// 宿主 0.3.0 的真实签名（`dsh-agent-preset-registry/lib/index.js`，2026-12-16 读 asar 核实）：
//   `list()` 回 `{ id, name?, description?, order?, broken? }[]`，**不含**插件清单；
//   `readDocument(id)` 是 async，回 `{ agentPreset, content, name?, description? }`，其中
//   `content` 是这一档 plugins 的 YAML 文本（`stringifyEntryYaml(plugins)`）——模块名在文本里，
//   不在对象上。`inspectCompositions()` 读的是**已建组合**的运行态模块，判不了「声明装了什么」。
// 所以：拿不到 list，或一等文档都没有 content → readable=false，调用方据此整单失败；
// 宿主没 readDocument 时同样判不可读，不拿 id 冒充检查过。
export async function loadPresetDocuments(registry: unknown): Promise<{ documents: PresetDocument[]; readable: boolean }> {
  const source = registry as { list?: () => Promise<{ id?: string }[]>; readDocument?: (id: string) => unknown } | undefined
  const listed = typeof source?.list === 'function' ? await source.list() : undefined
  if (listed === undefined || !Array.isArray(listed)) return { documents: [], readable: false }
  const documents: PresetDocument[] = []
  for (const entry of listed) {
    const id = typeof entry?.id === 'string' ? entry.id : undefined
    if (id === undefined) continue
    let raw: unknown
    try {
      raw = typeof source?.readDocument === 'function' ? await source.readDocument(id) : undefined
    } catch {
      /* 单档读失败只让这一档不可读，不连坐其他档 */
      raw = undefined
    }
    documents.push(toDocument(id, raw))
  }
  return { documents, readable: documents.some((doc) => doc.plugins !== undefined) }
}

function toDocument(id: string, raw: unknown): PresetDocument {
  const record = raw as Record<string, unknown> | undefined
  const document: PresetDocument = { id }
  if (typeof record?.description === 'string') document.description = record.description
  if (typeof record?.builtin === 'boolean') document.builtin = record.builtin
  if (Array.isArray(record?.plugins)) {
    document.plugins = (record.plugins as unknown[])
      .map((item) => item as { id?: unknown; name?: unknown } | undefined)
      .filter((item): item is { id?: unknown; name?: unknown } => item !== undefined && item !== null)
      .map((item) => ({ ...(typeof item.id === 'string' ? { id: item.id } : {}), ...(typeof item.name === 'string' ? { name: item.name } : {}) }))
    return document
  }
  if (typeof record?.content === 'string') {
    const names = declaredModulesOfYaml(record.content)
    if (names.length > 0) document.plugins = names.map((name) => ({ name }))
  }
  return document
}

// 从一档声明的 YAML 文本里抽插件模块名。两种文本都吃：
//   ① `readDocument` 回的 plugins 数组文本（顶层 `- id:` 条目）；
//   ② presets/<id>.patch.yml 整份（`- insert:` → `config:` → `plugins:` → 条目）。
// 只认 `plugins:` 块内的条目（没有 plugins 行时认顶层 `- ` 条目）。每个以 `- ` 起头的行
// 开一个新条目（声明里允许条目再嵌 `config.plugins`，那些子条目也是声明装上的模块，一并收）；
// 名字取条目的 `name:`，没有 name 时退回 `id:`。不做 YAML 全解析。
export function declaredModulesOfYaml(text: string): string[] {
  const lines = text.split(/\r?\n/)
  let base = -1
  for (const line of lines) {
    const m = /^([ \t]*)plugins:[ \t]*$/.exec(line)
    if (m !== null) { base = m[1].length; break }
  }
  if (base < 0) {
    for (const line of lines) {
      if (line.trim() === '' || /^[ \t]*#/.test(line)) continue
      const m = /^([ \t]*)- /.exec(line)
      if (m !== null) { base = m[1].length; break }
    }
  }
  if (base < 0) return []
  const names: string[] = []
  let opened = false
  let current: { id?: string; name?: string } = {}
  const flush = (): void => {
    if (opened) {
      const name = current.name ?? current.id
      if (name !== undefined && name !== '' && !names.includes(name)) names.push(name)
    }
    opened = false
    current = {}
  }
  for (const line of lines) {
    if (line.trim() === '' || /^[ \t]*#/.test(line)) continue
    const indent = line.length - line.trimStart().length
    if (indent <= base) { flush(); continue }
    const trimmed = line.trimStart()
    if (/^-[ \t]+/.test(trimmed)) flush()
    const body = trimmed.replace(/^-[ \t]*/, '')
    const nameMatch = /^name:[ \t]*'?([^'\n]+?)'?[ \t]*$/.exec(body)
    if (nameMatch !== null) { current.name = nameMatch[1]; opened = true; continue }
    const idMatch = /^id:[ \t]*'?([^'\n]+?)'?[ \t]*$/.exec(body)
    if (idMatch !== null) { current.id = idMatch[1]; opened = true }
  }
  flush()
  return names
}

export function declaredNamesOf(doc: PresetDocument): string[] {
  return (doc.plugins ?? []).map((plugin) => plugin.name ?? plugin.id ?? '').filter((name) => name !== '')
}
