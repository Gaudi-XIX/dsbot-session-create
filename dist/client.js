if (typeof window === "undefined" || !window.__ModuleLoader__) { /* 宿主没有客户端装载器：整块不执行 */ } else {
window.__ModuleLoader__.load({ id: "dsbot-session-create", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __hasOwnProp = Object.prototype.hasOwnProperty;
function __accessProp(key) {
  return this[key];
}
var __toCommonJS = (from) => {
  var entry = (__moduleCache ??= new WeakMap).get(from), desc;
  if (entry)
    return entry;
  entry = __defProp({}, "__esModule", { value: true });
  if (from && typeof from === "object" || typeof from === "function") {
    for (var key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(entry, key))
        __defProp(entry, key, {
          get: __accessProp.bind(from, key),
          enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
        });
  }
  __moduleCache.set(from, entry);
  return entry;
};
var __moduleCache;
var __returnValue = (v) => v;
function __exportSetter(name, newValue) {
  this[name] = __returnValue.bind(null, newValue);
}
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, {
      get: all[name],
      enumerable: true,
      configurable: true,
      set: __exportSetter.bind(all, name)
    });
};

// client/index.ts
var exports_client = {};
__export(exports_client, {
  name: () => name,
  inject: () => inject,
  apply: () => apply
});
module.exports = __toCommonJS(exports_client);

// client/config-form.ts
var LAUNCH_OPTIONS_ROUTE = "/session-create/launch-options";
var PROGRESS_CONFIG_ROUTE = "/session-create/progress-config";
var PROGRESS_FIELD_ORDER = [
  "scanMinutes",
  "idleMinutes",
  "stallMinutes",
  "inquiryCooldownMinutes",
  "inquiryMaxPerSession",
  "summaryCooldownMinutes",
  "summaryEnabled",
  "summaryListLimit"
];
var LABELS = {
  model: "模型",
  effort: "推理强度",
  permission: "权限档",
  preset: "预设",
  team_mode: "Agent 团队",
  deadlineMinutes: "超时分钟",
  workspace: "工作区",
  folder: "文件夹",
  workDir: "工作会话落点目录",
  title: "标题"
};
var PROGRESS_LABELS = {
  scanMinutes: { label: "扫描节拍", kind: "number", unit: "分钟", hint: "进度问询多久扫一轮" },
  idleMinutes: { label: "空闲阈值", kind: "number", unit: "分钟", hint: "会话空闲多久算「该探询」" },
  stallMinutes: { label: "在跑停滞阈值", kind: "number", unit: "分钟", hint: "在跑但事件序号多久没变算「疑似卡住」" },
  inquiryCooldownMinutes: { label: "探询冷却", kind: "number", unit: "分钟", hint: "同一会话两次自动探询的最小间隔" },
  inquiryMaxPerSession: { label: "单会话最多探询", kind: "number", unit: "次", hint: "同一会话最多自动探询几次" },
  summaryCooldownMinutes: { label: "汇总冷却", kind: "number", unit: "分钟", hint: "同一批两条汇总的最小间隔" },
  summaryEnabled: { label: "启用未收口汇总", kind: "boolean", hint: "跨档位时是否给派单方发未收口汇总" },
  summaryListLimit: { label: "汇总列表上限", kind: "number", unit: "单", hint: "汇总条最多列几单（1–20）" }
};
var FALLBACK_NOTE = "宿主注册表读不到，用内置值兜底";
var REORDERED_NOTE = "已整份重排，注释可能丢失";
var UNGROUPED_LABEL = "未分组";
var S = {
  panel: { display: "flex", flexDirection: "column", gap: 4 },
  field: { display: "flex", flexDirection: "column", gap: 6, padding: "8px 0" },
  head: { display: "flex", alignItems: "center", gap: 8 },
  label: { flex: 1, minWidth: 0, fontSize: 13, fontWeight: 500, lineHeight: 1.5, color: "var(--dsw-alias-label-primary)" },
  readonly: { opacity: 0.72 },
  toggleRow: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, fontSize: 13, lineHeight: 1.5, color: "var(--dsw-alias-label-primary)" },
  checkbox: { width: 16, height: 16, margin: 0, cursor: "pointer", accentColor: "var(--dsw-alias-brand-primary, #2563eb)" },
  select: {
    width: "100%",
    minHeight: 32,
    padding: "4px 8px",
    fontSize: 13,
    lineHeight: 1.5,
    borderRadius: 6,
    color: "var(--dsw-alias-label-primary)",
    background: "var(--dsw-alias-bg-layer-1)",
    border: "0.5px solid var(--dsw-alias-border-l2)"
  },
  hint: { margin: 0, fontSize: 12, lineHeight: 1.5, color: "var(--dsw-alias-label-tertiary)" },
  reason: { margin: 0, fontSize: 12, lineHeight: 1.5, color: "var(--dsw-alias-label-secondary)" },
  footer: { display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-start", padding: "12px 0", borderTop: "0.5px solid var(--dsw-alias-border-l2)" },
  failed: { margin: 0, fontSize: 12, lineHeight: 1.5, color: "var(--dsw-alias-state-error-primary)", whiteSpace: "pre-wrap" },
  saved: { margin: 0, fontSize: 12, lineHeight: 1.5, color: "var(--dsw-alias-label-secondary)" },
  note: { margin: "12px 0 0", fontSize: 12, lineHeight: 1.5, color: "var(--dsw-alias-label-tertiary)" },
  warnings: { margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 2 }
};
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}
function endpoint(route) {
  const location = globalThis.location;
  const origin = typeof location?.origin === "string" ? location.origin : "";
  return origin + route;
}
async function send(route, method, body) {
  const fetchLike = globalThis.fetch;
  if (typeof fetchLike !== "function")
    throw new Error("宿主没有 fetch，无法读取配置");
  const init = { method, headers: { accept: "application/json" } };
  if (body !== undefined) {
    init.headers = { accept: "application/json", "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return fetchLike(endpoint(route), init);
}
function failureOf(response, body) {
  const text = body?.error;
  if (typeof text === "string" && text.trim())
    return text;
  return `保存失败（HTTP ${response.status}）`;
}
function optionsOf(field, snapshot, model) {
  if (field.name === "effort" && model) {
    const linked = snapshot.candidates?.efforts?.[model];
    if (Array.isArray(linked) && linked.length > 0)
      return linked;
  }
  return Array.isArray(field.options) ? field.options : [];
}
function labelOf(option) {
  const base = option.label && option.label.trim() ? option.label : option.value;
  const note = option.note && option.note.trim() ? ` — ${option.note}` : "";
  return base + note;
}
function stageValue(draft, field) {
  const staged = draft[field.name];
  if (staged !== undefined)
    return staged;
  return field.value;
}
function buildLaunchPatch(draft) {
  return { ...draft };
}
function buildProgressFields() {
  return PROGRESS_FIELD_ORDER.map((name) => {
    const meta = PROGRESS_LABELS[name];
    const field = { name, kind: meta.kind, label: meta.label };
    if (meta.unit !== undefined)
      field.unit = meta.unit;
    if (meta.hint !== undefined)
      field.hint = meta.hint;
    return field;
  });
}
function progressValueOf(snapshot, name) {
  const current = snapshot.current?.[name];
  if (current !== undefined)
    return current;
  return snapshot.defaults[name];
}
function buildProgressPatch(draft) {
  return { ...draft };
}
function renderLaunchTree(deps, snapshot, draft, ui) {
  const { Button, Input } = deps;
  const h = deps.React.createElement;
  const snapshotValue = snapshot;
  if (snapshotValue === null) {
    return h("div", { style: S.panel }, h("p", { style: S.note, role: "status" }, "正在读取宿主配置…"), ui.failed === "" ? null : h("p", { style: S.failed, role: "alert" }, ui.failed));
  }
  const current = snapshotValue.current;
  const model = typeof draft.model === "string" ? draft.model : current?.model ?? "";
  const renderField = (field) => {
    const id = "dsbot-session-create-" + field.name;
    const label = LABELS[field.name] ?? field.name;
    const value = stageValue(draft, field);
    const disabled = field.editable === false || ui.saving;
    const options = optionsOf(field, snapshotValue, model);
    const fallback = snapshotValue.sources?.[field.name] === "fallback";
    const notes = [];
    if (field.editable === false && typeof field.reason === "string" && field.reason.trim()) {
      notes.push(h("p", { key: "reason", style: S.reason }, field.reason));
    }
    if (typeof field.hint === "string" && field.hint.trim()) {
      notes.push(h("p", { key: "hint", style: S.hint }, field.hint));
    }
    if (fallback) {
      notes.push(h("p", { key: "fallback", style: S.hint }, FALLBACK_NOTE));
    }
    if (field.kind === "boolean") {
      return h("div", { key: field.name, style: S.field }, h("div", { style: S.toggleRow }, h("label", { style: S.label, htmlFor: id }, label), h("input", {
        id,
        type: "checkbox",
        checked: value === true,
        disabled,
        style: S.checkbox,
        onChange: (event) => ui.stage(field.name, event?.target?.checked === true)
      })), notes);
    }
    let control;
    if (field.kind === "select" && options.length > 0) {
      const selected = typeof value === "string" ? value : "";
      const children = options.map((option) => h("option", { key: option.value, value: option.value }, labelOf(option)));
      if (selected !== "" && options.every((option) => option.value !== selected)) {
        children.unshift(h("option", { key: "__current", value: selected }, selected));
      }
      const hasEmpty = options.some((option) => option.value === "");
      const placeholder = hasEmpty ? [] : [h("option", { key: "__empty", value: "" }, field.name === "workspace" ? UNGROUPED_LABEL : "—")];
      control = h("select", {
        id,
        value: selected,
        disabled,
        style: S.select,
        onChange: (event) => ui.stage(field.name, event?.target?.value ?? "")
      }, placeholder.concat(children));
    } else {
      control = h(Input, {
        id,
        type: field.kind === "number" ? "number" : "text",
        value: typeof value === "number" ? String(value) : typeof value === "string" ? value : "",
        disabled,
        spellCheck: false,
        onChange: (event) => ui.stage(field.name, event?.target?.value ?? "")
      });
    }
    return h("div", { key: field.name, style: field.editable === false ? { ...S.field, ...S.readonly } : S.field }, h("label", { style: S.label, htmlFor: id }, label), control, notes);
  };
  const dirty = Object.keys(draft).length > 0;
  const failures = Array.isArray(snapshotValue.failures) ? snapshotValue.failures : [];
  return h("div", { style: S.panel }, failures.length === 0 ? null : h("ul", { style: S.warnings }, failures.map((failure) => h("li", { key: `${failure.provider}:${failure.message}`, style: S.reason }, `${failure.provider}：${failure.message}`))), h("div", { style: S.panel }, (snapshotValue.fields ?? []).map((field) => renderField(field))), h("div", { style: S.footer }, ui.failed === "" ? null : h("p", { style: S.failed, role: "alert" }, ui.failed), ui.saved ? h("p", { style: S.saved, role: "status" }, "已保存") : null, ui.reordered ? h("p", { style: S.reason, role: "status" }, REORDERED_NOTE) : null, h(Button, {
    variant: "primary",
    size: "sm",
    disabled: !dirty || ui.saving,
    onClick: () => {
      ui.onSave();
    }
  }, ui.saving ? "保存中…" : "保存")));
}
function renderProgressTree(deps, snapshot, draft, ui) {
  const { Button, Input } = deps;
  const h = deps.React.createElement;
  if (snapshot === null) {
    return h("div", { style: S.panel }, h("p", { style: S.note, role: "status" }, "正在读取进度阈值…"), ui.failed === "" ? null : h("p", { style: S.failed, role: "alert" }, ui.failed));
  }
  const fields = Array.isArray(snapshot.fields) && snapshot.fields.length > 0 ? snapshot.fields : buildProgressFields();
  const renderField = (field) => {
    const id = "dsbot-session-create-progress-" + field.name;
    const value = progressValueOf(snapshot, field.name);
    const disabled = snapshot.disabled === true || ui.saving;
    const label = field.unit !== undefined && field.unit !== "" ? `${field.label}（${field.unit}）` : field.label;
    if (field.kind === "boolean") {
      return h("div", { key: field.name, style: S.field }, h("div", { style: S.toggleRow }, h("label", { style: S.label, htmlFor: id }, label), h("input", {
        id,
        type: "checkbox",
        checked: value === true,
        disabled,
        style: S.checkbox,
        onChange: (event) => ui.stage(field.name, event?.target?.checked === true)
      })), typeof field.hint === "string" && field.hint.trim() ? h("p", { style: S.hint }, field.hint) : null);
    }
    return h("div", { key: field.name, style: S.field }, h("label", { style: S.label, htmlFor: id }, label), h(Input, {
      id,
      type: "number",
      value: typeof value === "number" ? String(value) : String(value ?? ""),
      disabled,
      onChange: (event) => {
        const raw = event?.target?.value ?? "";
        const parsed = Number(raw);
        ui.stage(field.name, raw === "" || !Number.isFinite(parsed) ? raw : parsed);
      }
    }), typeof field.hint === "string" && field.hint.trim() ? h("p", { style: S.hint }, field.hint) : null);
  };
  const dirty = Object.keys(draft).length > 0;
  return h("div", { style: S.panel }, snapshot.disabled === true ? h("p", { style: S.reason, role: "status" }, snapshot.reason ?? "progress-config.json 无效，进度问询已关闭") : null, h("div", { style: S.panel }, fields.map((field) => renderField(field))), h("div", { style: S.footer }, ui.failed === "" ? null : h("p", { style: S.failed, role: "alert" }, ui.failed), ui.saved ? h("p", { style: S.saved, role: "status" }, "已保存") : null, h(Button, {
    variant: "primary",
    size: "sm",
    disabled: !dirty || ui.saving,
    onClick: () => {
      ui.onSave();
    }
  }, ui.saving ? "保存中…" : "保存")));
}
function createClientBundle(deps) {
  const { React } = deps;
  const h = React.createElement;
  function SessionCreateForm() {
    const [snapshot, setSnapshot] = React.useState(null);
    const [draft, setDraft] = React.useState({});
    const [failed, setFailed] = React.useState("");
    const [saved, setSaved] = React.useState(false);
    const [reordered, setReordered] = React.useState(false);
    const [saving, setSaving] = React.useState(false);
    React.useEffect(() => {
      let live = true;
      (async () => {
        try {
          const response = await send(LAUNCH_OPTIONS_ROUTE, "GET");
          const body = await response.json();
          if (!live)
            return;
          if (!response.ok) {
            setFailed(failureOf(response, body));
            return;
          }
          const next = body;
          setSnapshot(next);
          setReordered(next?.reordered === true);
        } catch (error) {
          if (live)
            setFailed(messageOf(error));
        }
      })();
      return () => {
        live = false;
      };
    }, []);
    const stage = (name, value) => {
      setDraft((previous) => ({ ...previous, [name]: value }));
      setSaved(false);
    };
    const save = async () => {
      const patch = buildLaunchPatch(draft);
      if (Object.keys(patch).length === 0)
        return;
      setSaving(true);
      setFailed("");
      setSaved(false);
      try {
        const response = await send(LAUNCH_OPTIONS_ROUTE, "POST", patch);
        const body = await response.json();
        if (!response.ok) {
          setFailed(failureOf(response, body));
          return;
        }
        const next = body;
        setSnapshot(next);
        setReordered(next?.reordered === true);
        setDraft({});
        setSaved(true);
      } catch (error) {
        setFailed(messageOf(error));
      } finally {
        setSaving(false);
      }
    };
    return renderLaunchTree(deps, snapshot, draft, { failed, saved, reordered, saving, stage, onSave: () => {
      save();
    } });
  }
  function renderSeat(seat) {
    if (seat !== null && seat !== undefined && seat.view === "summary")
      return null;
    return h(SessionCreateForm, null);
  }
  function ProgressConfigForm() {
    const [snapshot, setSnapshot] = React.useState(null);
    const [draft, setDraft] = React.useState({});
    const [failed, setFailed] = React.useState("");
    const [saved, setSaved] = React.useState(false);
    const [saving, setSaving] = React.useState(false);
    React.useEffect(() => {
      let live = true;
      (async () => {
        try {
          const response = await send(PROGRESS_CONFIG_ROUTE, "GET");
          const body = await response.json();
          if (!live)
            return;
          if (!response.ok) {
            setFailed(failureOf(response, body));
            return;
          }
          setSnapshot(body);
        } catch (error) {
          if (live)
            setFailed(messageOf(error));
        }
      })();
      return () => {
        live = false;
      };
    }, []);
    const stage = (name, value) => {
      setDraft((previous) => ({ ...previous, [name]: value }));
      setSaved(false);
    };
    const save = async () => {
      const patch = buildProgressPatch(draft);
      if (Object.keys(patch).length === 0)
        return;
      setSaving(true);
      setFailed("");
      setSaved(false);
      try {
        const response = await send(PROGRESS_CONFIG_ROUTE, "POST", patch);
        const body = await response.json();
        if (!response.ok) {
          setFailed(failureOf(response, body));
          return;
        }
        setSnapshot(body);
        setDraft({});
        setSaved(true);
      } catch (error) {
        setFailed(messageOf(error));
      } finally {
        setSaving(false);
      }
    };
    return renderProgressTree(deps, snapshot, draft, { failed, saved, saving, stage, onSave: () => {
      save();
    } });
  }
  return { SessionCreateForm, renderSeat, ProgressConfigForm };
}
function defaultDeps() {
  const React = require("react");
  const { Button, Input } = require("@deepseek-ai/dsh-client-ui-primitives");
  return { React, Button, Input };
}
var cachedBundle;
function defaultBundle() {
  if (cachedBundle === undefined)
    cachedBundle = createClientBundle(defaultDeps());
  return cachedBundle;
}
function renderSeat(seat) {
  return defaultBundle().renderSeat(seat);
}

// client/index.ts
var name = "dsbot-session-create";
var inject = ["slots"];
var LOCALE = "dsbot-session-create";
var BUNDLE_SLOT = "plugins.bundle.config";
var ROW_SLOT = "plugins.row.config";
var BUNDLE_KEY = "dsbot-session-create";
var ROW_KEY = "dsbot-session-create#dsbot-session-create";
function warn(message, error) {
  try {
    console.warn("[dsbot-session-create] " + message, error);
  } catch {}
}
function registerSlot(ctx, slotName, key) {
  try {
    const slots = ctx?.slots;
    if (slots === null || slots === undefined)
      return;
    if (typeof slots.inject !== "function" || typeof slots.register !== "function")
      return;
    slots.inject(slotName, () => slots.register?.({ name: slotName, key, locale: LOCALE }, renderSeat));
  } catch (error) {
    warn("槽位注册跳过 " + slotName, error);
  }
}
function registerAll(ctx) {
  registerSlot(ctx, BUNDLE_SLOT, BUNDLE_KEY);
  registerSlot(ctx, ROW_SLOT, ROW_KEY);
}
function apply(ctx) {
  if (ctx === null || ctx === undefined)
    return;
  try {
    if (typeof ctx.inject !== "function")
      return;
    ctx.inject(["slots"], (scoped) => {
      try {
        registerAll(scoped ?? ctx);
      } catch (error) {
        warn("配置表单注册失败", error);
      }
    });
  } catch (error) {
    warn("槽位依赖不可用，配置表单不注册", error);
  }
}
return module.exports; } });
}
