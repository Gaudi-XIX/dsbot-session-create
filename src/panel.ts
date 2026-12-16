// 设置面板（宿主半边）：让用户直接选「派工会话的默认 preset」。
//
// 只写 `launch-options.json` 的 preset 一个字段，不新建配置文件、不动其余字段语义
// （design.md 关键决策 5）。面板本身是一张服务端渲染的自包含 HTML＋两条 HTTP 端点：
//   GET  /session-create/launch-options  → { current, template, presets, source }
//   POST /session-create/launch-options  → 只收 { preset: string }，写盘后回读校验
//   GET  /session-create/panel           → 单列表单页面，表单 POST 到上面那条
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
  type HostDefaultsSource,
  type LaunchConfig,
} from './config'
import { SessionCreateError, sessionCreateDir } from './core'

export const PANEL_ROUTE = '/session-create/launch-options'
export const PANEL_PAGE_ROUTE = '/session-create/panel'

// 宿主 `agentPresets.list()` 拿不到时的已知档 id：随包五档
// （planning-context.md:19，出处 presets/ 目录与 compositions.md:7）。
export const FALLBACK_PRESET_IDS = ['standard', 'cordis', 'chat', 'ptc', 'minimal']

// 表单只有一个字符串字段，给 64 KiB 余量；超过即 413，不把请求体读进内存。
const BODY_LIMIT_BYTES = 64 * 1024

export type PresetOption = { id: string; name?: string; description?: string; broken?: boolean }

export type PanelSnapshot = {
  current: LaunchConfig
  /** 首次生成模板时各字段会写什么（宿主「新建会话」的当前默认；与实际落盘无关时也不写盘）。 */
  template: LaunchConfig
  presets: PresetOption[]
  /** 'host' ＝档 id 取自宿主注册表；'fallback' ＝拿不到，用随包五档兜底。 */
  source: 'host' | 'fallback'
}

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

// 与 src/config.ts:162-168 configPath 同一套解析（那边是模块私有函数，本文件不改它）；
// env 覆盖优先，否则 <sessionCreateDir>/launch-options.json。改解析口径要两边同批改。
function launchOptionsPath(env: NodeJS.ProcessEnv, home: string): string {
  const override = env[LAUNCH_OPTIONS_ENV]?.trim()
  if (override) return override
  return join(sessionCreateDir(env, home), LAUNCH_OPTIONS_FILE)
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
async function listPresets(host: PanelHostCtx): Promise<{ presets: PresetOption[]; source: 'host' | 'fallback' }> {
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

async function readSnapshot(host: PanelHostCtx): Promise<PanelSnapshot> {
  const env = process.env
  const home = homedir()
  const defaults = hostSourceOf(host)
  const current = loadLaunchConfig({ env, home, host: defaults })
  const { presets, source } = await listPresets(host)
  return { current, template: hostInitialConfig(defaults), presets, source }
}

function sendJson(res: HttpResponse, status: number, body: unknown): void {
  const text = `${JSON.stringify(body, null, 2)}\n`
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(text)
}

function sendHtml(res: HttpResponse, status: number, html: string): void {
  res.statusCode = status
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(html)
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

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

// 只改 preset 的值，保留整行注释与字段顺序，也不做重排——用户在文件里写下的注释与排布
// 是他们的东西，面板没有理由抹掉。找不到唯一一行时（手写文件压成一行、键名带转义）
// 退化成整体重排：宁可丢注释也不留一份坏文件。
function rewritePreset(text: string, value: string): string {
  const lines = text.split(/\r?\n/)
  const target = /^(\s*"preset"\s*:\s*)"[^"\r\n]*"(.*)$/
  const hits: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string
    if (line.trimStart().startsWith('//')) continue
    if (target.test(line)) hits.push(index)
  }
  if (hits.length === 1) {
    const index = hits[0] as number
    const line = lines[index] as string
    lines[index] = line.replace(target, (_match, head: string, tail: string) => `${head}${JSON.stringify(value)}${tail}`)
    return lines.join('\n')
  }
  const stripped = lines
    .filter(line => !line.trimStart().startsWith('//'))
    .join('\n')
  const parsed = asPlainObject(JSON.parse(stripped))
  if (parsed === undefined) throw new SessionCreateError('config-invalid', 'launch-options.json: 顶层必须是对象')
  parsed.preset = value
  return `${JSON.stringify(parsed, null, 2)}\n`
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

// 写 preset 并回读校验：只该 preset 变，其余字段逐字段相同才算写成功。
function writePreset(host: PanelHostCtx, value: string, allowed: Set<string>): LaunchConfig {
  if (!allowed.has(value)) {
    throw new SessionCreateError(
      'preset-invalid',
      `未知的 preset：${JSON.stringify(value)}；可用值：${[...allowed].join(', ')}`,
    )
  }
  const env = process.env
  const home = homedir()
  const defaults = hostSourceOf(host)
  const path = launchOptionsPath(env, home)
  // 先读一遍：顺带在建模板（文件不存在时）、并让坏配置在这里 fail-closed，一个字节都不写。
  const before = loadLaunchConfig({ env, home, host: defaults })
  const next = rewritePreset(readFileSync(path, 'utf8'), value)
  writeAtomic(path, next)
  const after = loadLaunchConfig({ env, home, host: defaults })
  const expected: LaunchConfig = { ...before, preset: value }
  if (JSON.stringify(after) !== JSON.stringify(expected)) {
    throw new SessionCreateError(
      'write-verify-failed',
      '写入后回读的配置与预期不一致；文件已原子替换，请检查 launch-options.json',
    )
  }
  return after
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function renderOptions(snapshot: PanelSnapshot): string {
  const selected = snapshot.current.preset
  const rows: string[] = []
  const specials: { id: string; title: string; note: string }[] = [
    {
      id: PRESET_DEFAULT_MARK,
      title: '按任务自动判定（auto，缺省）',
      note: '不预设固定档：派单方按判据决定——这张卡要动 DSH 本身（插件、宿主、preset、技能正文、客户端）→ cordis，否则 standard。',
    },
    {
      id: PRESET_HOST_MARK,
      title: '不跟随宿主默认（default）',
      note: '不读宿主默认档，直接按 standard 落座（与显式写 standard 等价，仅在回执里记成 default）。',
    },
  ]
  for (const special of specials) {
    rows.push(renderRow(special.id, special.title, special.note, selected))
  }
  for (const preset of snapshot.presets) {
    if (preset.id === PRESET_DEFAULT_MARK || preset.id === PRESET_HOST_MARK) continue
    const note = preset.description ?? (preset.broken === true ? '（宿主标记该档已损坏）' : '')
    const title = preset.name !== undefined && preset.name !== preset.id ? `${preset.id} — ${preset.name}` : preset.id
    rows.push(renderRow(preset.id, title, note, selected))
  }
  return rows.join('\n')
}

function renderRow(id: string, title: string, note: string, selected: string): string {
  const checked = id === selected ? ' checked' : ''
  const noteHtml = note === '' ? '' : `<span class="note">${escapeHtml(note)}</span>`
  return `<label class="row"><input type="radio" name="preset" value="${escapeHtml(id)}"${checked}><span class="id">${escapeHtml(title)}</span>${noteHtml}</label>`
}

function renderPage(snapshot: PanelSnapshot): string {
  const sourceNote = snapshot.source === 'host'
    ? '档 id 取自宿主预设注册表。'
    : '宿主预设注册表读不到，档 id 用随包五档兜底。'
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>派工会话默认 preset</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.6 system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; margin: 0; padding: 24px; max-width: 720px; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  p.hint { margin: 0 0 20px; opacity: .72; }
  form { display: block; }
  label.row { display: block; padding: 10px 12px; border: 1px solid rgba(127,127,127,.35); border-radius: 8px; margin-bottom: 8px; cursor: pointer; }
  label.row:hover { border-color: rgba(90,140,255,.8); }
  label.row input { margin-right: 8px; }
  label.row .id { font-weight: 600; }
  label.row .note { display: block; margin: 4px 0 0 24px; opacity: .72; font-size: 13px; }
  button { margin-top: 14px; padding: 8px 18px; font: inherit; border-radius: 8px; border: 1px solid rgba(127,127,127,.5); cursor: pointer; }
  #status { margin-top: 12px; min-height: 22px; }
  .meta { margin-top: 22px; padding-top: 14px; border-top: 1px solid rgba(127,127,127,.3); opacity: .72; font-size: 13px; }
</style>
<h1>派工会话的默认 preset</h1>
<p class="hint">当前默认档：<code>${escapeHtml(snapshot.current.preset)}</code>。保存只改 <code>launch-options.json</code> 的 preset 一个字段，其余字段与注释原样保留。</p>
<form id="f" method="post" action="${PANEL_ROUTE}">
${renderOptions(snapshot)}
<button type="submit">保存</button>
<div id="status" role="status" aria-live="polite"></div>
</form>
<div class="meta">${escapeHtml(sourceNote)}一单里显式传 preset 仍以该单为准；这里是「没显式指定时的默认」。</div>
<script>
(function () {
  var form = document.getElementById('f');
  var status = document.getElementById('status');
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var chosen = form.querySelector('input[name="preset"]:checked');
    if (!chosen) { status.textContent = '先选一个档。'; return; }
    status.textContent = '保存中…';
    fetch(form.getAttribute('action'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: chosen.value })
    }).then(function (response) {
      return response.json().then(function (data) { return { ok: response.ok, data: data }; });
    }).then(function (result) {
      if (!result.ok) { status.textContent = '保存失败：' + String((result.data && result.data.error) || '未知原因'); return; }
      status.textContent = '已保存，当前默认档：' + result.data.current.preset;
    }).catch(function (error) {
      status.textContent = '保存失败：' + String((error && error.message) || error);
    });
  });
})();
</script>
</html>
`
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
  const extra = Object.keys(body).filter(key => key !== 'preset')
  if (extra.length > 0) {
    sendJson(res, 400, { error: `只接受 preset 一个字段，多了：${extra.join(', ')}` })
    return
  }
  const preset = body.preset
  if (typeof preset !== 'string' || preset.trim() === '') {
    sendJson(res, 400, { error: 'preset 必须是非空字符串' })
    return
  }
  const value = preset.trim()
  const { presets } = await listPresets(host)
  const allowed = new Set<string>([PRESET_DEFAULT_MARK, PRESET_HOST_MARK, ...presets.map(option => option.id)])
  try {
    const current = writePreset(host, value, allowed)
    const after = await listPresets(host)
    sendJson(res, 200, {
      current,
      presets: after.presets,
      source: after.source,
    })
  } catch (error) {
    sendJson(res, statusOf(error), { error: reasonOf(error) })
  }
}

async function handlePage(host: PanelHostCtx, res: HttpResponse): Promise<void> {
  sendHtml(res, 200, renderPage(await readSnapshot(host)))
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
      // 首页与 JSON 端点都按匿名准入：面板是给人用浏览器直接打开的，没有凭据也打得开。
      // Connection 仍对匿名路由检查来源；能写的东西只有 preset 一个值，不含凭据与路径。
      // 重复 (kind, path) 会抛（同一插件被加载两次），逐条吞掉即可：路由是幂等的。
      const routes: { kind: 'exact'; path: string; handler: (req: HttpRequest, res: HttpResponse) => void | Promise<void> }[] = [
        {
          kind: 'exact',
          path: PANEL_ROUTE,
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
        },
        {
          kind: 'exact',
          path: PANEL_PAGE_ROUTE,
          handler: async (req, res) => {
            try {
              const method = (req.method ?? 'GET').toUpperCase()
              if (method !== 'GET') {
                res.setHeader('allow', 'GET')
                sendJson(res, 405, { error: `不支持的方法 ${method}` })
                return
              }
              await handlePage(host, res)
            } catch (error) {
              sendJson(res, statusOf(error), { error: reasonOf(error) })
            }
          },
        },
      ]
      for (const route of routes) {
        try {
          webServer.register?.({ ...route, auth: 'anonymous' })
        } catch {
          // 同路径已有人注册（插件被加载两次／宿主版本换了路由契约）：丢掉这一条，不影响另一条。
        }
      }
    })
  } catch {
    // 注入这一步本身失败（宿主没有 webServer、或 inject 契约不同）：静默跳过。
  }
}
