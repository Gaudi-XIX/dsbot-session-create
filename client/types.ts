// 快照契约（design §Data Model）：与宿主 src/panel.ts 的 PanelSnapshot 同构。
// 客户端只消费宿主 HTTP 路由吐出的这份形状，不自造候选、不读任何本地文件。

export type FieldName =
  | 'model'
  | 'effort'
  | 'permission'
  | 'preset'
  | 'team_mode'
  | 'deadlineMinutes'
  | 'workspace'
  | 'folder'
  | 'workDir'
  | 'title'

/** title 由每单显式给定，不在 launch-options 里，POST 体也不含它。 */
export type EditableFieldName = Exclude<FieldName, 'title'>

export type FieldOption = { value: string; label: string; note?: string }

export type FieldKind = 'text' | 'number' | 'boolean' | 'select'

export type FieldView = {
  name: FieldName
  kind: FieldKind
  editable: boolean
  value: string | number | boolean | ''
  /** editable=false 时必有非空值。 */
  reason?: string
  /** kind='select' 时必有，且绝不为空数组。 */
  options?: FieldOption[]
  /** 宿主当前默认等提示。 */
  hint?: string
}

export type CandidateSet = {
  presets: FieldOption[]
  /** 第 0 项恒为「未分组」，value ''。 */
  workspaces: FieldOption[]
  permissions: FieldOption[]
  /** value 形如 'provider/model'；宿主目录拿不到时为空数组。 */
  models: FieldOption[]
  /** key = model 的 'provider/model'。 */
  efforts: Record<string, FieldOption[]>
}

export type ModelFailure = { provider: string; message: string }

/** 9 个可改字段的当前值（= LaunchConfig）。 */
export type LaunchView = {
  model: string
  effort: string
  permission: string
  preset: string
  team_mode: boolean
  deadlineMinutes: number | ''
  workspace: string
  folder: string
  workDir: string
}

export type SourceName = EditableFieldName

export type SourceKind = 'host' | 'fallback'

export type PanelSnapshot = {
  current: LaunchView
  template: LaunchView
  /** 恰 10 行。 */
  fields: FieldView[]
  candidates: CandidateSet
  sources: Record<SourceName, SourceKind>
  failures: ModelFailure[]
  /** 写入后因找不到唯一行而整体重排时为 true。 */
  reordered?: boolean
}

/** POST 体：9 个可改字段的可选子集。 */
export type FieldPatch = Partial<Record<EditableFieldName, string | number | boolean>>

/** 非 200 的响应体。 */
export type ErrorBody = { error: string }

// ---------------------------------------------------------------------------
// 进度问询阈值（独立文件 progress-config.json，8 键）——客户端契约。
//
// 浏览器半边拿不到 node 半 `src/config.ts` 的 `PROGRESS_CONFIG_KEYS`，故 8 键在此
// 独立声明；`test/client-bundle.test.ts` 从 `../src/config` import 真值并逐键断言相等，
// 把两份拷贝锁死（单一事实源仍在 src/config.ts，漂移即红）。
// ---------------------------------------------------------------------------

export type ProgressFieldName =
  | 'scanMinutes'
  | 'idleMinutes'
  | 'stallMinutes'
  | 'inquiryCooldownMinutes'
  | 'inquiryMaxPerSession'
  | 'summaryCooldownMinutes'
  | 'summaryEnabled'
  | 'summaryListLimit'

/** 快照里解析出的当前值；缺键 = 文件没写这一项，界面回落默认且不计入脏字段。 */
export type ProgressValues = Partial<Record<ProgressFieldName, number | boolean>>

/** 8 键默认值（= src/config.ts 的 DEFAULT_PROGRESS_CONFIG）。 */
export type ProgressDefaults = Record<ProgressFieldName, number | boolean>

export type ProgressFieldView = {
  name: ProgressFieldName
  kind: 'number' | 'boolean'
  label: string
  unit?: string
  hint?: string
}

/** 进度阈值快照：一份 GET 回包。 */
export type ProgressSnapshot = {
  current: ProgressValues
  defaults: ProgressDefaults
  /** 可选：宿主下发的字段元数据；缺省时客户端按内置 8 键定义生成。 */
  fields?: ProgressFieldView[]
  /** 文件整份无效时置 true（未知键/错类型 → 关掉进度问询）。 */
  disabled?: boolean
  reason?: string
}

/** POST 体：8 个阈值的可选子集（只含脏字段）。 */
export type ProgressPatch = Partial<Record<ProgressFieldName, number | boolean>>
