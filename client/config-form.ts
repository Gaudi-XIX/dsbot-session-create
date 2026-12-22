// 插件详情页的配置表单（浏览器半边）。
//
// 数据全部来自宿主 HTTP 路由（design C-1）：GET 拿整份快照，POST 一次提交所有脏字段。
// 这里不碰文件系统、不读 profile 配置、不自造候选——候选只从快照的 candidates 取。
//
// 依赖注入（design D-1）：React 与 @deepseek-ai/* primitives 不再在模块顶层 require，
// 而是由 `createClientBundle(deps)` 注入。生产入口 `renderSeat` / `SessionCreateForm` /
// 生产入口走惰性包装，首次调用才 `require` 宿主外部依赖；测试入口直接用
// `createClientBundle(stubDeps)` 注入 stub，从而在没有 node_modules 的仓里也能 import 源码、
// 断言渲染与「只发脏字段」。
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

/** 客户端半边依赖：由宿主 factory 的 require 供给，或由测试注入 stub。 */
export type ClientDeps = {
  React: ReactLike
  Button: PrimitiveComponent
  Input: PrimitiveComponent
}

export const LAUNCH_OPTIONS_ROUTE = '/session-create/launch-options'


const LABELS: Record<FieldName, string> = {
  model: '模型',
  effort: '推理强度',
  permission: '权限档',
  preset: '预设',
  team_mode: 'Agent 团队',
  allowVariableWorkspace: '接受可变工作区',
  workspace: '工作区',
  folder: '文件夹',
  workDir: '工作会话落点目录',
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

// ---------------------------------------------------------------------------
// 纯函数（不碰 React，测试可直接断言）
// ---------------------------------------------------------------------------

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function endpoint(route: string): string {
  const location = (globalThis as { location?: { origin?: string } }).location
  const origin = typeof location?.origin === 'string' ? location.origin : ''
  return origin + route
}

async function send(route: string, method: 'GET' | 'POST', body?: unknown): Promise<unknown> {
  const fetchLike = (globalThis as { fetch?: (url: string, init?: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> }).fetch
  if (typeof fetchLike !== 'function') throw new Error('宿主没有 fetch，无法读取配置')
  const init: Record<string, unknown> = { method, headers: { accept: 'application/json' } }
  if (body !== undefined) {
    init.headers = { accept: 'application/json', 'content-type': 'application/json' }
    init.body = JSON.stringify(body)
  }
  return fetchLike(endpoint(route), init)
}

function failureOf(response: { status: number }, body: unknown): string {
  const text = (body as { error?: unknown } | null)?.error
  if (typeof text === 'string' && text.trim()) return text
  return `保存失败（HTTP ${response.status}）`
}

/** effort 候选跟着当前选中的 model 走；拿不到该 model 的候选时退回字段自带候选。 */
export function optionsOf(field: FieldView, snapshot: PanelSnapshot, model: string): FieldOption[] {
  if (field.name === 'effort' && model) {
    const linked = snapshot.candidates?.efforts?.[model]
    if (Array.isArray(linked) && linked.length > 0) return linked
  }
  return Array.isArray(field.options) ? field.options : []
}

export function labelOf(option: FieldOption): string {
  const base = option.label && option.label.trim() ? option.label : option.value
  const note = option.note && option.note.trim() ? ` — ${option.note}` : ''
  return base + note
}

export function stageValue(draft: FieldPatch, field: FieldView): string | number | boolean {
  const staged = (draft as Record<string, unknown>)[field.name]
  if (staged !== undefined) return staged as string | number | boolean
  return field.value
}

/** 只发脏字段：把当前 draft 原样作为 POST 体（空 draft = 不发）。 */
export function buildLaunchPatch(draft: FieldPatch): FieldPatch {
  return { ...(draft as FieldPatch) }
}


// 渲染树（纯函数：入参 deps / snapshot / draft / ui，返回元素树；组件只负责维护 hook 状态）
// ---------------------------------------------------------------------------

type LaunchUi = {
  failed: string
  saved: boolean
  reordered: boolean
  saving: boolean
  stage: (name: FieldName, value: string | number | boolean) => void
  onSave: () => void
}

export function renderLaunchTree(deps: ClientDeps, snapshot: PanelSnapshot | null, draft: FieldPatch, ui: LaunchUi): unknown {
  const { Button, Input } = deps
  const h = deps.React.createElement
  const snapshotValue = snapshot
  if (snapshotValue === null) {
    return h('div', { style: S.panel },
      h('p', { style: S.note, role: 'status' }, '正在读取宿主配置…'),
      ui.failed === '' ? null : h('p', { style: S.failed, role: 'alert' }, ui.failed),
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
    const disabled = field.editable === false || ui.saving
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
            onChange: (event: { target?: { checked?: boolean } }) => ui.stage(field.name, event?.target?.checked === true),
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
        onChange: (event: { target?: { value?: string } }) => ui.stage(field.name, event?.target?.value ?? ''),
      }, placeholder.concat(children))
    } else {
      control = h(Input, {
        id,
        type: field.kind === 'number' ? 'number' : 'text',
        value: typeof value === 'number' ? String(value) : (typeof value === 'string' ? value : ''),
        disabled,
        spellCheck: false,
        onChange: (event: { target?: { value?: string } }) => ui.stage(field.name, event?.target?.value ?? ''),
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
      ui.failed === '' ? null : h('p', { style: S.failed, role: 'alert' }, ui.failed),
      ui.saved ? h('p', { style: S.saved, role: 'status' }, '已保存') : null,
      ui.reordered ? h('p', { style: S.reason, role: 'status' }, REORDERED_NOTE) : null,
      h(Button, {
        variant: 'primary',
        size: 'sm',
        disabled: !dirty || ui.saving,
        onClick: () => { ui.onSave() },
      }, ui.saving ? '保存中…' : '保存'),
    ),
  )
}


// 组件工厂：hooks 维护状态，渲染交给上面的纯函数
// ---------------------------------------------------------------------------

export type ClientBundle = {
  SessionCreateForm: (props?: unknown) => unknown
  renderSeat: (seat?: { view?: string } | null) => unknown
}

export function createClientBundle(deps: ClientDeps): ClientBundle {
  const { React } = deps
  const h = React.createElement

  function SessionCreateForm(): unknown {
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
          const response = await send(LAUNCH_OPTIONS_ROUTE, 'GET') as { ok: boolean; status: number; json: () => Promise<unknown> }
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

    const stage = (name: FieldName, value: string | number | boolean): void => {
      setDraft((previous) => ({ ...(previous as FieldPatch), [name]: value }))
      setSaved(false)
    }

    const save = async (): Promise<void> => {
      const patch = buildLaunchPatch(draft)
      if (Object.keys(patch).length === 0) return
      setSaving(true)
      setFailed('')
      setSaved(false)
      try {
        const response = await send(LAUNCH_OPTIONS_ROUTE, 'POST', patch) as { ok: boolean; status: number; json: () => Promise<unknown> }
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

    return renderLaunchTree(deps, snapshot, draft, { failed, saved, reordered, saving, stage, onSave: () => { void save() } })
  }

  /** 槽位组件：同一份组件注册到 detail 与 row 两个槽。列表行是摘要视图，返回 null 不占位。 */
  function renderSeat(seat?: { view?: string } | null): unknown {
    if (seat !== null && seat !== undefined && seat.view === 'summary') return null
    return h(SessionCreateForm, null)
  }


  return { SessionCreateForm, renderSeat }
}

// ---------------------------------------------------------------------------
// 惰性默认 bundle：首次调用才 require 宿主外部依赖（模块 import 不触发 require）
// ---------------------------------------------------------------------------

function defaultDeps(): ClientDeps {
  const React = require('react') as ReactLike
  const { Button, Input } = require('@deepseek-ai/dsh-client-ui-primitives') as {
    Button: PrimitiveComponent
    Input: PrimitiveComponent
  }
  return { React, Button, Input }
}

let cachedBundle: ClientBundle | undefined

function defaultBundle(): ClientBundle {
  if (cachedBundle === undefined) cachedBundle = createClientBundle(defaultDeps())
  return cachedBundle
}

export function SessionCreateForm(): unknown {
  return defaultBundle().SessionCreateForm()
}

/** 槽位组件导出（client/index.ts 按此名 import）。 */
export function renderSeat(seat?: { view?: string } | null): unknown {
  return defaultBundle().renderSeat(seat)
}
