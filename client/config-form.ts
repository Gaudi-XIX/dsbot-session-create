// 插件详情页的配置表单（浏览器半边）。
//
// 数据全部来自宿主 HTTP 路由（design C-1）：GET 拿整份快照，POST 一次提交所有脏字段。
// 这里不碰文件系统、不读 profile 配置、不自造候选——候选只从快照的 candidates 取。
//
// 为什么用 CommonJS 的 require：scripts/build-client.mjs 把 react 与 @deepseek-ai/*
// 留在外部，运行时由宿主 factory 传进来的 require 供给。
import type {
  FieldName,
  FieldOption,
  FieldPatch,
  FieldView,
  PanelSnapshot,
  SourceName,
} from './types'

type ReactLike = {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown
  useState: <S>(initial: S | (() => S)) => [S, (next: S | ((prev: S) => S)) => void]
  useEffect: (setup: () => void | (() => void), deps?: readonly unknown[]) => void
}

type PrimitiveComponent = (props: Record<string, unknown> | null, ...children: unknown[]) => unknown

const React = require('react') as ReactLike
const { Button, Input } = require('@deepseek-ai/dsh-client-ui-primitives') as {
  Button: PrimitiveComponent
  Input: PrimitiveComponent
}
const h = React.createElement

export const LAUNCH_OPTIONS_ROUTE = '/session-create/launch-options'

const LABELS: Record<FieldName, string> = {
  model: '模型',
  effort: '推理强度',
  permission: '权限档',
  preset: '预设',
  team_mode: 'Agent 团队',
  deadlineMinutes: '超时分钟',
  workspace: '工作区',
  folder: '文件夹',
  title: '标题',
}

const FALLBACK_NOTE = '宿主注册表读不到，用内置值兜底'
const REORDERED_NOTE = '已整份重排，注释可能丢失'
const UNGROUPED_LABEL = '未分组'

const S = {
  panel: { display: 'flex', flexDirection: 'column', gap: 4 },
  field: { display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 0' },
  head: { display: 'flex', alignItems: 'center', gap: 8 },
  label: { flex: 1, minWidth: 0, fontSize: 13, fontWeight: 500, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
  readonly: { opacity: 0.72 },
  toggleRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, fontSize: 13, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' },
  checkbox: { width: 16, height: 16, margin: 0, cursor: 'pointer', accentColor: 'var(--dsw-alias-brand-primary, #2563eb)' },
  select: {
    width: '100%',
    minHeight: 32,
    padding: '4px 8px',
    fontSize: 13,
    lineHeight: 1.5,
    borderRadius: 6,
    color: 'var(--dsw-alias-label-primary)',
    background: 'var(--dsw-alias-bg-layer-1)',
    border: '0.5px solid var(--dsw-alias-border-l2)',
  },
  hint: { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
  reason: { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
  footer: { display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'flex-start', padding: '12px 0', borderTop: '0.5px solid var(--dsw-alias-border-l2)' },
  failed: { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-state-error-primary)', whiteSpace: 'pre-wrap' },
  saved: { margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-secondary)' },
  note: { margin: '12px 0 0', fontSize: 12, lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' },
  warnings: { margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 2 },
} as const

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function endpoint(): string {
  const location = (globalThis as { location?: { origin?: string } }).location
  const origin = typeof location?.origin === 'string' ? location.origin : ''
  return origin + LAUNCH_OPTIONS_ROUTE
}

async function send(method: 'GET' | 'POST', body?: FieldPatch): Promise<unknown> {
  const fetchLike = (globalThis as { fetch?: (url: string, init?: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> }).fetch
  if (typeof fetchLike !== 'function') throw new Error('宿主没有 fetch，无法读取配置')
  const init: Record<string, unknown> = { method, headers: { accept: 'application/json' } }
  if (body !== undefined) {
    init.headers = { accept: 'application/json', 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  return fetchLike(endpoint(), init)
}

function failureOf(response: { status: number }, body: unknown): string {
  const text = (body as { error?: unknown } | null)?.error
  if (typeof text === 'string' && text.trim()) return text
  return `保存失败（HTTP ${response.status}）`
}

/** effort 候选跟着当前选中的 model 走；拿不到该 model 的候选时退回字段自带候选。 */
function optionsOf(field: FieldView, snapshot: PanelSnapshot, model: string): FieldOption[] {
  if (field.name === 'effort' && model) {
    const linked = snapshot.candidates?.efforts?.[model]
    if (Array.isArray(linked) && linked.length > 0) return linked
  }
  return Array.isArray(field.options) ? field.options : []
}

function labelOf(option: FieldOption): string {
  const base = option.label && option.label.trim() ? option.label : option.value
  const note = option.note && option.note.trim() ? ` — ${option.note}` : ''
  return base + note
}

function stageValue(draft: FieldPatch, field: FieldView): string | number | boolean {
  const staged = (draft as Record<string, unknown>)[field.name]
  if (staged !== undefined) return staged as string | number | boolean
  return field.value
}

export function SessionCreateForm(): unknown {
  const [snapshot, setSnapshot] = React.useState<PanelSnapshot | null>(null)
  const [draft, setDraft] = React.useState<FieldPatch>({})
  const [failed, setFailed] = React.useState('')
  const [saved, setSaved] = React.useState(false)
  const [reordered, setReordered] = React.useState(false)
  const [saving, setSaving] = React.useState(false)

  React.useEffect(() => {
    let live = true
    void (async () => {
      try {
        const response = await send('GET') as { ok: boolean; status: number; json: () => Promise<unknown> }
        const body = await response.json()
        if (!live) return
        if (!response.ok) {
          setFailed(failureOf(response, body))
          return
        }
        const next = body as PanelSnapshot
        setSnapshot(next)
        setReordered(next?.reordered === true)
      } catch (error) {
        if (live) setFailed(messageOf(error))
      }
    })()
    return () => { live = false }
  }, [])

  const snapshotValue = snapshot as PanelSnapshot | null

  const stage = (name: FieldName, value: string | number | boolean): void => {
    setDraft((previous) => ({ ...(previous as FieldPatch), [name]: value }))
    setSaved(false)
  }

  const save = async (): Promise<void> => {
    const patch: FieldPatch = { ...(draft as FieldPatch) }
    if (Object.keys(patch).length === 0) return
    setSaving(true)
    setFailed('')
    setSaved(false)
    try {
      const response = await send('POST', patch) as { ok: boolean; status: number; json: () => Promise<unknown> }
      const body = await response.json()
      if (!response.ok) {
        setFailed(failureOf(response, body))
        return
      }
      const next = body as PanelSnapshot
      setSnapshot(next)
      setReordered(next?.reordered === true)
      setDraft({})
      setSaved(true)
    } catch (error) {
      setFailed(messageOf(error))
    } finally {
      setSaving(false)
    }
  }

  if (snapshotValue === null) {
    return h('div', { style: S.panel },
      h('p', { style: S.note, role: 'status' }, '正在读取宿主配置…'),
      failed === '' ? null : h('p', { style: S.failed, role: 'alert' }, failed),
    )
  }

  const current = snapshotValue.current
  const model = typeof (draft as Record<string, unknown>).model === 'string'
    ? (draft as Record<string, unknown>).model as string
    : current?.model ?? ''

  const renderField = (field: FieldView): unknown => {
    const id = 'dsbot-session-create-' + field.name
    const label = LABELS[field.name] ?? field.name
    const value = stageValue(draft, field)
    const disabled = field.editable === false || saving
    const options = optionsOf(field, snapshotValue, model)
    const fallback = (snapshotValue.sources as Partial<Record<SourceName, string>>)?.[field.name] === 'fallback'

    const notes: unknown[] = []
    if (field.editable === false && typeof field.reason === 'string' && field.reason.trim()) {
      notes.push(h('p', { key: 'reason', style: S.reason }, field.reason))
    }
    if (typeof field.hint === 'string' && field.hint.trim()) {
      notes.push(h('p', { key: 'hint', style: S.hint }, field.hint))
    }
    if (fallback) {
      notes.push(h('p', { key: 'fallback', style: S.hint }, FALLBACK_NOTE))
    }

    if (field.kind === 'boolean') {
      return h('div', { key: field.name, style: S.field },
        h('div', { style: S.toggleRow },
          h('label', { style: S.label, htmlFor: id }, label),
          h('input', {
            id,
            type: 'checkbox',
            checked: value === true,
            disabled,
            style: S.checkbox,
            onChange: (event: { target?: { checked?: boolean } }) => stage(field.name, event?.target?.checked === true),
          }),
        ),
        notes,
      )
    }

    let control: unknown
    if (field.kind === 'select' && options.length > 0) {
      const selected = typeof value === 'string' ? value : ''
      const children: unknown[] = options.map((option) => h('option', { key: option.value, value: option.value }, labelOf(option)))
      // 当前值不在候选里时补一项，免得下拉显示成第一项、把用户没选过的值当成选中。
      if (selected !== '' && options.every((option) => option.value !== selected)) {
        children.unshift(h('option', { key: '__current', value: selected }, selected))
      }
      // 候选里已有空串（工作区的「未分组」恒为 ''）就不再补占位项，否则同一个值出现两次。
      const hasEmpty = options.some((option) => option.value === '')
      const placeholder = hasEmpty
        ? []
        : [h('option', { key: '__empty', value: '' }, field.name === 'workspace' ? UNGROUPED_LABEL : '—')]
      control = h('select', {
        id,
        value: selected,
        disabled,
        style: S.select,
        onChange: (event: { target?: { value?: string } }) => stage(field.name, event?.target?.value ?? ''),
      }, placeholder.concat(children))
    } else {
      control = h(Input, {
        id,
        type: field.kind === 'number' ? 'number' : 'text',
        value: typeof value === 'number' ? String(value) : (typeof value === 'string' ? value : ''),
        disabled,
        spellCheck: false,
        onChange: (event: { target?: { value?: string } }) => stage(field.name, event?.target?.value ?? ''),
      })
    }

    return h('div', { key: field.name, style: field.editable === false ? { ...S.field, ...S.readonly } : S.field },
      h('label', { style: S.label, htmlFor: id }, label),
      control,
      notes,
    )
  }

  const dirty = Object.keys(draft as FieldPatch).length > 0
  const failures = Array.isArray(snapshotValue.failures) ? snapshotValue.failures : []

  return h('div', { style: S.panel },
    failures.length === 0
      ? null
      : h('ul', { style: S.warnings },
        failures.map((failure) => h('li', { key: `${failure.provider}:${failure.message}`, style: S.reason },
          `${failure.provider}：${failure.message}`))),
    h('div', { style: S.panel }, (snapshotValue.fields ?? []).map((field) => renderField(field))),
    h('div', { style: S.footer },
      failed === '' ? null : h('p', { style: S.failed, role: 'alert' }, failed),
      saved ? h('p', { style: S.saved, role: 'status' }, '已保存') : null,
      reordered ? h('p', { style: S.reason, role: 'status' }, REORDERED_NOTE) : null,
      h(Button, {
        variant: 'primary',
        size: 'sm',
        disabled: !dirty || saving,
        onClick: () => { void save() },
      }, saving ? '保存中…' : '保存'),
    ),
  )
}

/**
 * 槽位组件：同一份组件注册到 detail 与 row 两个槽。
 * 列表行是摘要视图，按 agy 同版本样本的口径返回 null，不占位。
 */
export function renderSeat(seat?: { view?: string } | null): unknown {
  if (seat !== null && seat !== undefined && seat.view === 'summary') return null
  return h(SessionCreateForm, null)
}
