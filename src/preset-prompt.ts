// 选档提示词：注册 create_session 时先放通用文案，随后异步读宿主 agentPresets.list()，
// 把此刻可用的档（id / 名称 / 说明）拼成一段提示词回填进工具描述——
// 选哪一档由派单方读描述后自己定，插件不写任何「什么卡选什么档」的语义判断。

export type PresetEntry = {
  id: string
  name?: string
  description?: string
  broken?: unknown
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

// 宿主 list() 回的形状是 { id, name?, description?, order?, broken? }[]；这里只保留要展示的四项。
export function toPresetEntries(raw: unknown): PresetEntry[] {
  if (!Array.isArray(raw)) return []
  const entries: PresetEntry[] = []
  for (const item of raw) {
    const record = item as { id?: unknown; name?: unknown; description?: unknown; broken?: unknown } | undefined
    const id = nonEmpty(record?.id)
    if (id === undefined) continue
    const entry: PresetEntry = { id }
    const pname = nonEmpty(record?.name)
    if (pname !== undefined) entry.name = pname
    const pdesc = nonEmpty(record?.description)
    if (pdesc !== undefined) entry.description = pdesc
    if (record?.broken !== undefined) entry.broken = record.broken
    entries.push(entry)
  }
  return entries
}

// broken 一律剔除出可选清单（坏档造出来的会话跑不起来），单独一句点出来，别让派单方选到。
export function formatPresetPrompt(entries: PresetEntry[]): string {
  const usable = entries.filter((entry) => entry.broken === undefined)
  const broken = entries.filter((entry) => entry.broken !== undefined)
  const lines: string[] = [
    '选档（preset）：由派单方自己判断——插件不替你选。下面是这个宿主此刻可用的 agent 预设，读它们的名称与说明，挑最贴合这张卡的一项，显式传给 `preset`：',
  ]
  if (usable.length === 0) {
    lines.push('- （宿主此刻没有报告任何可用的档）')
  } else {
    for (const entry of usable) {
      const label = entry.name === undefined ? entry.id : `${entry.id}（${entry.name}）`
      lines.push(entry.description === undefined ? `- ${label}` : `- ${label}：${entry.description}`)
    }
  }
  if (broken.length > 0) {
    lines.push(`以下档宿主已标记损坏、跑不起来，不要选：${broken.map((entry) => entry.id).join('、')}`)
  }
  lines.push('不传 `preset`（或传 `auto`）＝不替你选，取宿主当前默认档。')
  return lines.join('\n')
}

// 宿主没暴露/读不出清单时的通用文案：不含任何档名判断，只把选择权交回派单方。
export function fallbackPresetPrompt(reason?: string): string {
  const head = '选档（preset）：由派单方自己判断——插件不替你选。这个宿主此刻没有给出可读的 agent 预设清单，请按这张卡要干什么自行决定 `preset`（传一个档名），或传 `auto` 取宿主默认档。'
  return reason === undefined ? head : `${head}（读取失败：${reason}）`
}

type ListableRegistry = { list?: () => unknown }

// 读宿主 agentPresets.list()；任何失败都落回通用文案，不抛。
export async function loadPresetPrompt(services: { agentPresets?: unknown }): Promise<{ prompt: string; source: 'host' | 'fallback' }> {
  const registry = services.agentPresets as ListableRegistry | undefined
  if (typeof registry?.list !== 'function') {
    return { prompt: fallbackPresetPrompt('宿主没有 agentPresets.list'), source: 'fallback' }
  }
  try {
    const raw = await registry.list()
    const entries = toPresetEntries(raw)
    if (entries.length === 0) {
      return { prompt: fallbackPresetPrompt('宿主返回的档清单为空或是认不出的形状'), source: 'fallback' }
    }
    return { prompt: formatPresetPrompt(entries), source: 'host' }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return { prompt: fallbackPresetPrompt(reason), source: 'fallback' }
  }
}