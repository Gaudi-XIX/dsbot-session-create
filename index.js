// src/index.ts
import { defineTool } from "@deepseek-ai/dsh-tools";

// src/autoresume.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { mkdir as mkdir3, readFile as readFile3, rename as rename3, writeFile as writeFile3 } from "node:fs/promises";
import { homedir as homedir3 } from "node:os";
import { dirname as dirname5, join as join4 } from "node:path";

// src/core.ts
import { randomUUID } from "node:crypto";
import { appendFile, mkdir as mkdir2, readFile as readFile2, rename as rename2, stat as stat2, writeFile as writeFile2 } from "node:fs/promises";

// src/file-cache.ts
import { readFile, stat } from "node:fs/promises";
var FILE_CACHE_MAX_SLOTS = 64;
var slots = new Map;
var counters = new Map;
var totals = { reads: 0, hits: 0, misses: 0, parses: 0 };
function slotKey(slot, path) {
  return `${slot}\x00${path}`;
}
function counterOf(slot) {
  let entry = counters.get(slot);
  if (entry === undefined) {
    entry = { reads: 0, hits: 0, misses: 0, parses: 0 };
    counters.set(slot, entry);
  }
  return entry;
}
function bump(slot, field) {
  counterOf(slot)[field] += 1;
  totals[field] += 1;
}
function keyOf(stats) {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: Number(stats.size),
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs
  };
}
function sameKey(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function put(slot, path, key, value) {
  const physical = slotKey(slot, path);
  slots.delete(physical);
  slots.set(physical, { path, key, value });
  if (slots.size <= FILE_CACHE_MAX_SLOTS)
    return;
  const drop = Math.ceil(FILE_CACHE_MAX_SLOTS / 2);
  let removed = 0;
  for (const oldest of slots.keys()) {
    slots.delete(oldest);
    removed += 1;
    if (removed >= drop)
      break;
  }
}
function peekSlot(slot, path) {
  return slots.get(slotKey(slot, path))?.value;
}
function peekSlotKey(slot, path) {
  return slots.get(slotKey(slot, path))?.key;
}
async function readThrough(slot, path, parse) {
  let stats;
  try {
    stats = await stat(path, { bigint: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      invalidateSlot(slot, path);
      bump(slot, "misses");
      return;
    }
    throw error;
  }
  const key = keyOf(stats);
  const existing = slots.get(slotKey(slot, path));
  if (existing !== undefined && sameKey(existing.key, key)) {
    bump(slot, "hits");
    return existing.value;
  }
  bump(slot, "misses");
  const text = await readFile(path, "utf8");
  bump(slot, "reads");
  const value = parse(text);
  bump(slot, "parses");
  if (value !== undefined)
    put(slot, path, key, value);
  return value;
}
async function installSlot(slot, path, value, expectedBytes) {
  let stats;
  try {
    stats = await stat(path, { bigint: true });
  } catch {
    invalidateSlot(slot, path);
    return;
  }
  if (Number(stats.size) !== expectedBytes) {
    invalidateSlot(slot, path);
    return;
  }
  put(slot, path, keyOf(stats), value);
}
function invalidateSlot(slot, path) {
  if (path !== undefined) {
    slots.delete(slotKey(slot, path));
    return;
  }
  for (const physical of [...slots.keys()]) {
    if (physical.startsWith(`${slot}\x00`))
      slots.delete(physical);
  }
}

// src/core.ts
import { homedir as homedir2 } from "node:os";
import { dirname as dirname4, join as join3 } from "node:path";

// src/outbox.ts
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
var RECEIPT_OUTBOX_FILE = "receipt-outbox.json";
var RECEIPT_OUTBOX_ENV = "DSH_SESSION_CREATE_OUTBOX";
var RECEIPT_OUTBOX_DISABLE_ENV = "DSH_SESSION_CREATE_OUTBOX_DISABLE";
var RECEIPT_BACKOFF_MS = [30000, 60000, 120000, 300000, 600000];
var RECEIPT_MAX_ATTEMPTS = 40;
var RECEIPT_RETENTION_MS = 86400000;
var RECEIPT_OUTBOX_MAX = 100;
function kindOf(entry) {
  return entry.kind ?? "receipt";
}
function deadlineIdOf(sessionId) {
  return `${sessionId}@deadline`;
}
function receiptIdOf(sessionId, terminalKey) {
  return `${sessionId}@${terminalKey}`;
}
function defaultOutboxPath(env, home, ledgerPath) {
  const override = (env[RECEIPT_OUTBOX_ENV] ?? "").trim();
  if (override !== "")
    return override;
  if (ledgerPath !== "")
    return join(dirname(ledgerPath), RECEIPT_OUTBOX_FILE);
  const dshHome = (env.DSH_HOME ?? "").trim() === "" ? join(home, ".dsh") : env.DSH_HOME;
  return join(dshHome, "bot", "session-create", RECEIPT_OUTBOX_FILE);
}
function isReceiptEntry(value) {
  if (typeof value !== "object" || value === null)
    return false;
  const entry = value;
  const status = entry.status;
  return typeof entry.receiptId === "string" && typeof entry.sessionId === "string" && typeof entry.headSeq === "number" && typeof entry.endTime === "number" && (status === "pending" || status === "delivered" || status === "abandoned");
}
var OUTBOX_SLOT = "outbox";
function parseOutbox(path, text) {
  if (text.trim() === "")
    return [];
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed))
    throw new Error(`${path} is not a receipt outbox (expected a JSON array of entries)`);
  return parsed.filter(isReceiptEntry);
}
async function readOutbox(path) {
  const cached = await readThrough(OUTBOX_SLOT, path, (text) => parseOutbox(path, text));
  return cached === undefined ? [] : cached.slice();
}
async function writeOutbox(path, entries) {
  await mkdir(dirname(path), { recursive: true });
  const text = `${JSON.stringify(entries, null, 2)}
`;
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, path);
  await installSlot(OUTBOX_SLOT, path, entries.slice(), Buffer.byteLength(text));
}
var writing = new Map;
async function mutateOutbox(path, mutate, now = Date.now()) {
  const previous = writing.get(path) ?? Promise.resolve();
  const next = previous.then(async () => {
    const current = await readOutbox(path);
    const updated = pruneEntries(mutate(current), now);
    if (JSON.stringify(updated) !== JSON.stringify(current))
      await writeOutbox(path, updated);
    return updated;
  });
  writing.set(path, next.then(() => {
    return;
  }, () => {
    return;
  }));
  return next;
}
function enqueueEntry(entries, entry) {
  const found = entries.find((item) => item.receiptId === entry.receiptId);
  if (found === undefined)
    return [...entries, entry];
  return entries.map((item) => item.receiptId === entry.receiptId ? { ...item, attempts: item.attempts + 1, lastAttemptAt: item.lastAttemptAt ?? entry.createdAt } : item);
}
function enqueueDeadline(entries, entry) {
  const receiptId = deadlineIdOf(entry.sessionId);
  if (entries.some((item) => item.receiptId === receiptId))
    return entries;
  return [
    ...entries,
    {
      ...entry,
      headSeq: entry.headSeq ?? 0,
      receiptId,
      kind: "deadline"
    }
  ];
}
function closeDeadline(entries, sessionId, patch) {
  const receiptId = deadlineIdOf(sessionId);
  return entries.map((entry) => {
    if (entry.receiptId !== receiptId || entry.kind !== "deadline" || entry.status !== "pending")
      return entry;
    return { ...entry, ...patch };
  });
}
function pendingDeadlines(entries, sessionId) {
  return pendingOf(entries, sessionId).filter((entry) => kindOf(entry) === "deadline" && entry.deadline !== undefined);
}
function closeEntry(entries, sessionId, patch, options = {}) {
  return entries.map((entry) => {
    if (entry.sessionId !== sessionId || entry.status !== "pending")
      return entry;
    if (options.only !== undefined && entry.receiptId !== options.only)
      return entry;
    if (options.keep !== undefined && entry.receiptId === options.keep)
      return entry;
    return { ...entry, ...patch };
  });
}
function pruneEntries(entries, now) {
  const kept = entries.filter((entry) => {
    if (entry.status === "pending")
      return true;
    if (typeof entry.closedAt !== "number")
      return true;
    return now - entry.closedAt < RECEIPT_RETENTION_MS;
  });
  const excess = kept.length - RECEIPT_OUTBOX_MAX;
  if (excess <= 0)
    return kept;
  const droppable = kept.filter((entry) => entry.status !== "pending" && typeof entry.closedAt === "number").sort((a, b) => a.closedAt - b.closedAt);
  const drop = new Set(droppable.slice(0, excess).map((entry) => entry.receiptId));
  return drop.size === 0 ? kept : kept.filter((entry) => !drop.has(entry.receiptId));
}
function retryDelayOf(attempts, backoff = RECEIPT_BACKOFF_MS) {
  const table = backoff.length === 0 ? RECEIPT_BACKOFF_MS : backoff;
  const index = Math.min(Math.max(Math.trunc(attempts), 0), table.length - 1);
  return table[index];
}
function pendingOf(entries, sessionId) {
  return entries.filter((entry) => entry.status === "pending" && (sessionId === undefined || entry.sessionId === sessionId));
}

// src/config.ts
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname as dirname2, join as join2 } from "node:path";
var LAUNCH_OPTIONS_ENV = "DSH_SESSION_CREATE_LAUNCH_OPTIONS";
var LAUNCH_OPTIONS_FILE = "launch-options.json";
var PRESET_DEFAULT_MARK = "auto";
var PRESET_HOST_MARK = "default";
var DEFAULT_LAUNCH_CONFIG = {
  model: "",
  effort: "",
  permission: "danger-full-access",
  preset: PRESET_DEFAULT_MARK,
  team_mode: false,
  deadlineMinutes: "",
  workspace: "",
  folder: "",
  workDir: ""
};
var CONFIG_KEYS = new Set(Object.keys(DEFAULT_LAUNCH_CONFIG));
function hostInitialConfig(host) {
  const initial = { ...DEFAULT_LAUNCH_CONFIG };
  if (!host)
    return initial;
  try {
    const selection = host.agentDefaultModel?.currentSelection?.();
    if (selection && typeof selection.provider === "string" && typeof selection.model === "string" && selection.provider.trim() && selection.model.trim()) {
      initial.model = `${selection.provider.trim()}/${selection.model.trim()}`;
    }
    if (selection && typeof selection.reasoningEffort === "string" && selection.reasoningEffort.trim()) {
      initial.effort = selection.reasoningEffort.trim();
    }
  } catch {}
  try {
    const direct = host.permissionPresets?.defaultPreset;
    const fromGetter = typeof direct === "string" && direct.trim() ? direct.trim() : undefined;
    const fromCatalog = fromGetter ?? host.permissionPresets?.catalog?.()?.defaultPreset;
    if (typeof fromCatalog === "string" && fromCatalog.trim())
      initial.permission = fromCatalog.trim();
  } catch {}
  try {
    const team = host.agentTeams?.defaultEnabled;
    if (typeof team === "boolean")
      initial.team_mode = team;
  } catch {}
  return initial;
}
function renderTemplate(config) {
  const body = JSON.stringify({
    model: config.model,
    effort: config.effort,
    permission: config.permission,
    preset: config.preset,
    team_mode: config.team_mode,
    deadlineMinutes: config.deadlineMinutes,
    workspace: config.workspace,
    folder: config.folder,
    workDir: config.workDir
  }, null, 2);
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
`;
}
function invalid(message) {
  return new SessionCreateError("config-invalid", message);
}
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validateString(value, field, fallback) {
  if (typeof value !== "string")
    throw invalid(`launch-options.json: ${field} 必须是字符串`);
  const trimmed = value.trim();
  return trimmed || fallback;
}
function validateOptionalString(value, field) {
  if (value === undefined)
    return "";
  if (typeof value !== "string")
    throw invalid(`launch-options.json: ${field} 必须是字符串`);
  return value.trim();
}
function validateLaunchConfig(value) {
  if (!isPlainObject(value))
    throw invalid("launch-options.json: 顶层必须是对象");
  for (const key of Object.keys(value)) {
    if (!CONFIG_KEYS.has(key))
      throw invalid(`launch-options.json: 未知字段 ${key}`);
  }
  const model = validateString(value.model, "model", "");
  if (model) {
    const slash = model.indexOf("/");
    if (slash <= 0 || slash === model.length - 1) {
      throw invalid("launch-options.json: model 必须是 provider/model");
    }
    if (model.slice(0, slash).trim() !== model.slice(0, slash) || model.slice(slash + 1).trim() !== model.slice(slash + 1)) {
      throw invalid("launch-options.json: model 必须是 provider/model");
    }
  }
  const permission = validateString(value.permission, "permission", DEFAULT_LAUNCH_CONFIG.permission);
  const preset = validateString(value.preset, "preset", DEFAULT_LAUNCH_CONFIG.preset);
  const effort = validateString(value.effort, "effort", "");
  let teamMode = DEFAULT_LAUNCH_CONFIG.team_mode;
  if (value.team_mode !== undefined) {
    if (typeof value.team_mode !== "boolean")
      throw invalid("launch-options.json: team_mode 必须是布尔值");
    teamMode = value.team_mode;
  }
  let deadlineMinutes = DEFAULT_LAUNCH_CONFIG.deadlineMinutes;
  if (value.deadlineMinutes !== undefined && value.deadlineMinutes !== "") {
    if (typeof value.deadlineMinutes !== "number" || !Number.isFinite(value.deadlineMinutes) || value.deadlineMinutes <= 0) {
      throw invalid("launch-options.json: deadlineMinutes 必须是空串或正有限数");
    }
    deadlineMinutes = value.deadlineMinutes;
  }
  const workspaceValue = validateOptionalString(value.workspace, "workspace");
  const folderValue = validateOptionalString(value.folder, "folder");
  const workDirValue = validateOptionalString(value.workDir, "workDir");
  return {
    model,
    effort,
    permission,
    preset,
    team_mode: teamMode,
    deadlineMinutes,
    workspace: workspaceValue,
    folder: folderValue,
    workDir: workDirValue
  };
}
function configPath(options) {
  const env = options.env ?? process.env;
  const override = env[LAUNCH_OPTIONS_ENV]?.trim();
  if (override)
    return override;
  const home = options.home ?? homedir();
  return join2(sessionCreateDir(env, home), LAUNCH_OPTIONS_FILE);
}
function loadLaunchConfig(options = {}) {
  const path = configPath(options);
  const log = options.log ?? ((message) => console.warn(message));
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = error.code;
    if (code !== "ENOENT")
      throw invalid(`读取 launch-options.json 失败: ${error.message}`);
    const initial = hostInitialConfig(options.host);
    try {
      mkdirSync(dirname2(path), { recursive: true });
      writeFileSync(path, renderTemplate(initial), { encoding: "utf8", flag: "wx" });
      return initial;
    } catch (writeError) {
      const writeCode = writeError.code;
      if (writeCode === "EEXIST") {
        try {
          text = readFileSync(path, "utf8");
        } catch (readError) {
          throw invalid(`读取 launch-options.json 失败: ${readError.message}`);
        }
      } else {
        log(`launch-options.json 模板写入失败，本次用默认值: ${writeError.message}`);
        return { ...DEFAULT_LAUNCH_CONFIG };
      }
    }
  }
  const stripped = text.split(/\r?\n/).filter((line) => !line.trimStart().startsWith("//")).join(`
`);
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch (error) {
    throw invalid(`launch-options.json 不是合法 JSON: ${error.message}`);
  }
  return validateLaunchConfig(parsed);
}
var PROGRESS_CONFIG_FILE = "progress-config.json";
var DEFAULT_PROGRESS_CONFIG = {
  scanMinutes: 30,
  idleMinutes: 30,
  stallMinutes: 60,
  inquiryCooldownMinutes: 60,
  inquiryMaxPerSession: 2,
  summaryCooldownMinutes: 60,
  summaryEnabled: true,
  summaryListLimit: 5
};
var PROGRESS_CONFIG_KEYS = [
  "scanMinutes",
  "idleMinutes",
  "stallMinutes",
  "inquiryCooldownMinutes",
  "inquiryMaxPerSession",
  "summaryCooldownMinutes",
  "summaryEnabled",
  "summaryListLimit"
];
function positiveInteger(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}
function validateProgressConfig(value) {
  const fallback = { disabled: true, config: { ...DEFAULT_PROGRESS_CONFIG } };
  if (!isPlainObject(value))
    return { ...fallback, reason: "progress-config.json: 顶层必须是对象" };
  for (const key of Object.keys(value)) {
    if (!PROGRESS_CONFIG_KEYS.includes(key)) {
      return { ...fallback, reason: `progress-config.json: 未知字段 ${key}` };
    }
  }
  const config = { ...DEFAULT_PROGRESS_CONFIG };
  for (const key of PROGRESS_CONFIG_KEYS) {
    if (value[key] === undefined)
      continue;
    if (key === "summaryEnabled") {
      if (typeof value[key] !== "boolean")
        return { ...fallback, reason: "progress-config.json: summaryEnabled 必须是布尔值" };
      config.summaryEnabled = value[key];
      continue;
    }
    const parsed = positiveInteger(value[key]);
    if (parsed === undefined)
      return { ...fallback, reason: `progress-config.json: ${key} 必须是正整数` };
    config[key] = parsed;
  }
  if (config.summaryListLimit > 20) {
    return { ...fallback, reason: "progress-config.json: summaryListLimit 必须是 1–20 的整数" };
  }
  return { disabled: false, config };
}
function loadProgressConfig(path, log) {
  const defaults = { disabled: false, config: { ...DEFAULT_PROGRESS_CONFIG } };
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = error?.code;
    if (code !== "ENOENT")
      log?.(`progress-config.json 读不出来，进度问询按全默认继续: ${error.message}`);
    return defaults;
  }
  if (text.trim() === "")
    return defaults;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { disabled: true, reason: `progress-config.json 不是合法 JSON: ${error.message}`, config: { ...DEFAULT_PROGRESS_CONFIG } };
  }
  return validateProgressConfig(parsed);
}

// src/preset-surface.ts
var SURFACE_MODULES = {
  files: ["@deepseek-ai/dsh-tool-fs"],
  edit: ["@deepseek-ai/dsh-tool-fs"],
  write: ["@deepseek-ai/dsh-tool-fs"],
  search: ["@deepseek-ai/dsh-tool-fs-search"],
  bash: ["@deepseek-ai/dsh-tool-bash", "@deepseek-ai/dsh-tool-bash-persistent", "@deepseek-ai/dsh-tool-pwsh", "@deepseek-ai/dsh-tool-pwsh-persistent"],
  subagent: ["@deepseek-ai/dsh-tool-subagent", "@deepseek-ai/dsh-tool-subagent-control"],
  workflow: ["@deepseek-ai/dsh-tool-workflow", "@deepseek-ai/dsh-workflow-ptc"],
  skill: ["@deepseek-ai/dsh-tool-skill", "@deepseek-ai/dsh-skill-filesystem"],
  web: ["@deepseek-ai/dsh-tool-web"],
  document: ["@deepseek-ai/dsh-tool-document"],
  cordis: ["@deepseek-ai/dsh-tool-cordis", "@deepseek-ai/dsh-tool-registry-ptc"],
  plugins: ["@deepseek-ai/dsh-plugin-manager/tools", "@deepseek-ai/dsh-plugin-market/tools"],
  todo: ["@deepseek-ai/dsh-tool-todo"],
  jobs: ["@deepseek-ai/dsh-tool-jobs"],
  schedule: ["@deepseek-ai/dsh-tool-schedule"],
  present: ["@deepseek-ai/dsh-tool-present"],
  ask: ["@deepseek-ai/dsh-tool-ask-user"],
  plan: ["@deepseek-ai/dsh-plan-mode", "@deepseek-ai/dsh-tool-registry-ptc"],
  mcp: ["@deepseek-ai/dsh-mcp-client"]
};
var TOOL_MODULES = {
  read: ["@deepseek-ai/dsh-tool-fs"],
  write: ["@deepseek-ai/dsh-tool-fs"],
  edit: ["@deepseek-ai/dsh-tool-fs"],
  glob: ["@deepseek-ai/dsh-tool-fs-search"],
  grep: ["@deepseek-ai/dsh-tool-fs-search"],
  bash: ["@deepseek-ai/dsh-tool-bash", "@deepseek-ai/dsh-tool-bash-persistent", "@deepseek-ai/dsh-tool-pwsh", "@deepseek-ai/dsh-tool-pwsh-persistent"],
  task: ["@deepseek-ai/dsh-tool-subagent"],
  subagent: ["@deepseek-ai/dsh-tool-subagent"],
  web_search: ["@deepseek-ai/dsh-tool-web"],
  web_fetch: ["@deepseek-ai/dsh-tool-web"],
  cordis_inspect: ["@deepseek-ai/dsh-tool-cordis"],
  todo: ["@deepseek-ai/dsh-tool-todo"],
  job_list: ["@deepseek-ai/dsh-tool-jobs"],
  schedule_view: ["@deepseek-ai/dsh-tool-schedule"],
  present: ["@deepseek-ai/dsh-tool-present"],
  ask_user_question: ["@deepseek-ai/dsh-tool-ask-user"]
};
var MCP_PREFIX = "mcp__";
function parseRequired(required) {
  const capabilities = [];
  const unknown = [];
  for (const raw of required) {
    const entry = raw.trim();
    if (entry === "")
      continue;
    if (isKnownSurface(entry) || entry.startsWith("@") || entry.startsWith(MCP_PREFIX)) {
      capabilities.push(entry);
      continue;
    }
    unknown.push(entry);
  }
  return { capabilities, unknown };
}
function isKnownSurface(entry) {
  return Object.prototype.hasOwnProperty.call(SURFACE_MODULES, entry) || Object.prototype.hasOwnProperty.call(TOOL_MODULES, entry);
}
function hitsSurface(entry, declaredNames) {
  if (entry.startsWith(MCP_PREFIX))
    return false;
  const candidates = SURFACE_MODULES[entry] ?? TOOL_MODULES[entry];
  if (candidates !== undefined)
    return declaredNames.some((name) => candidates.includes(name));
  return declaredNames.some((name) => name === entry || name.startsWith(`${entry}/`));
}
function missingSurfaces(required, declaredNames) {
  return parseRequired(required).capabilities.filter((entry) => !hitsSurface(entry, declaredNames));
}
async function loadPresetDocuments(registry) {
  const source = registry;
  const listed = typeof source?.list === "function" ? await source.list() : undefined;
  if (listed === undefined || !Array.isArray(listed))
    return { documents: [], readable: false };
  const documents = [];
  for (const entry of listed) {
    const id = typeof entry?.id === "string" ? entry.id : undefined;
    if (id === undefined)
      continue;
    let raw;
    try {
      raw = typeof source?.readDocument === "function" ? await source.readDocument(id) : undefined;
    } catch {
      raw = undefined;
    }
    documents.push(toDocument(id, raw));
  }
  return { documents, readable: documents.some((doc) => doc.plugins !== undefined) };
}
function toDocument(id, raw) {
  const record = raw;
  const document = { id };
  if (typeof record?.description === "string")
    document.description = record.description;
  if (typeof record?.builtin === "boolean")
    document.builtin = record.builtin;
  if (Array.isArray(record?.plugins)) {
    document.plugins = record.plugins.map((item) => item).filter((item) => item !== undefined && item !== null).map((item) => ({ ...typeof item.id === "string" ? { id: item.id } : {}, ...typeof item.name === "string" ? { name: item.name } : {} }));
    return document;
  }
  if (typeof record?.content === "string") {
    const names = declaredModulesOfYaml(record.content);
    if (names.length > 0)
      document.plugins = names.map((name) => ({ name }));
  }
  return document;
}
function declaredModulesOfYaml(text) {
  const lines = text.split(/\r?\n/);
  let base = -1;
  for (const line of lines) {
    const m = /^([ \t]*)plugins:[ \t]*$/.exec(line);
    if (m !== null) {
      base = m[1].length;
      break;
    }
  }
  if (base < 0) {
    for (const line of lines) {
      if (line.trim() === "" || /^[ \t]*#/.test(line))
        continue;
      const m = /^([ \t]*)- /.exec(line);
      if (m !== null) {
        base = m[1].length;
        break;
      }
    }
  }
  if (base < 0)
    return [];
  const names = [];
  let opened = false;
  let current = {};
  const flush = () => {
    if (opened) {
      const name = current.name ?? current.id;
      if (name !== undefined && name !== "" && !names.includes(name))
        names.push(name);
    }
    opened = false;
    current = {};
  };
  for (const line of lines) {
    if (line.trim() === "" || /^[ \t]*#/.test(line))
      continue;
    const indent = line.length - line.trimStart().length;
    if (indent <= base) {
      flush();
      continue;
    }
    const trimmed = line.trimStart();
    if (/^-[ \t]+/.test(trimmed))
      flush();
    const body = trimmed.replace(/^-[ \t]*/, "");
    const nameMatch = /^name:[ \t]*'?([^'\n]+?)'?[ \t]*$/.exec(body);
    if (nameMatch !== null) {
      current.name = nameMatch[1];
      opened = true;
      continue;
    }
    const idMatch = /^id:[ \t]*'?([^'\n]+?)'?[ \t]*$/.exec(body);
    if (idMatch !== null) {
      current.id = idMatch[1];
      opened = true;
    }
  }
  flush();
  return names;
}
function declaredNamesOf(doc) {
  return (doc.plugins ?? []).map((plugin) => plugin.name ?? plugin.id ?? "").filter((name) => name !== "");
}

// src/progress-inquiry.ts
import { mkdirSync as mkdirSync2, readFileSync as readFileSync2, renameSync, writeFileSync as writeFileSync2 } from "node:fs";
import { dirname as dirname3 } from "node:path";
var PROGRESS_STATE_FILE = "progress-inquiry.json";
var PROGRESS_STATE_VERSION = 1;
var PROGRESS_MAX_SESSIONS = 500;
var MINUTE_MS = 60000;
function emptyProgressState() {
  return { version: PROGRESS_STATE_VERSION, sessions: {}, batches: {} };
}
var nodeProgressStateIo = {
  readText: (path) => {
    try {
      return readFileSync2(path, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT")
        return;
      throw error;
    }
  },
  writeText: (path, text) => {
    mkdirSync2(dirname3(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync2(tmp, text, "utf8");
    renameSync(tmp, path);
  }
};
function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function normalizeProgressState(parsed) {
  const state = emptyProgressState();
  if (typeof parsed !== "object" || parsed === null)
    return state;
  const raw = parsed;
  if (typeof raw.sessions === "object" && raw.sessions !== null && !Array.isArray(raw.sessions)) {
    for (const [sessionId, value] of Object.entries(raw.sessions)) {
      if (sessionId === "" || typeof value !== "object" || value === null || Array.isArray(value))
        continue;
      const entry = value;
      const firstSeenAt = finiteNumber(entry.firstSeenAt);
      const session = { firstSeenAt: firstSeenAt ?? 0 };
      const lastSeq = finiteNumber(entry.lastSeq);
      if (lastSeq !== undefined)
        session.lastSeq = lastSeq;
      const lastSeqChangeAt = finiteNumber(entry.lastSeqChangeAt);
      if (lastSeqChangeAt !== undefined)
        session.lastSeqChangeAt = lastSeqChangeAt;
      const inquiryCount = finiteNumber(entry.inquiryCount);
      if (inquiryCount !== undefined)
        session.inquiryCount = inquiryCount;
      const lastInquiryAt = finiteNumber(entry.lastInquiryAt);
      if (lastInquiryAt !== undefined)
        session.lastInquiryAt = lastInquiryAt;
      const stuckNotifiedAt = finiteNumber(entry.stuckNotifiedAt);
      if (stuckNotifiedAt !== undefined)
        session.stuckNotifiedAt = stuckNotifiedAt;
      const settledAt = finiteNumber(entry.settledAt);
      if (settledAt !== undefined)
        session.settledAt = settledAt;
      state.sessions[sessionId] = session;
    }
  }
  if (typeof raw.batches === "object" && raw.batches !== null && !Array.isArray(raw.batches)) {
    for (const [key, value] of Object.entries(raw.batches)) {
      if (key === "" || typeof value !== "object" || value === null || Array.isArray(value))
        continue;
      const entry = value;
      const baselineN = finiteNumber(entry.baselineN);
      const maxN = finiteNumber(entry.maxN);
      const baselineAt = finiteNumber(entry.baselineAt);
      if (baselineN === undefined || maxN === undefined || baselineAt === undefined)
        continue;
      const tiersSent = Array.isArray(entry.tiersSent) ? entry.tiersSent.map((item) => finiteNumber(item)).filter((item) => item !== undefined) : [];
      const batch = {
        baselineN,
        maxN,
        baselineAt,
        tiersSent,
        summaryCount: finiteNumber(entry.summaryCount) ?? 0
      };
      const lastSummaryAt = finiteNumber(entry.lastSummaryAt);
      if (lastSummaryAt !== undefined)
        batch.lastSummaryAt = lastSummaryAt;
      state.batches[key] = batch;
    }
  }
  return state;
}
function readProgressState(path, options = {}) {
  const io = options.io ?? nodeProgressStateIo;
  let text;
  try {
    text = io.readText(path);
  } catch (error) {
    options.log?.(`the progress state file could not be read, so this scan starts from an empty state (${error.message}).`);
    return emptyProgressState();
  }
  if (text === undefined || text.trim() === "")
    return emptyProgressState();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    options.log?.(`the progress state file is not valid JSON, so this scan starts from an empty state (${error.message}).`);
    return emptyProgressState();
  }
  return normalizeProgressState(parsed);
}
function sortedProgressState(state) {
  const sessions = {};
  for (const sessionId of Object.keys(state.sessions).sort())
    sessions[sessionId] = state.sessions[sessionId];
  const batches = {};
  for (const key of Object.keys(state.batches).sort())
    batches[key] = state.batches[key];
  return { version: state.version, sessions, batches };
}
function serializeProgressState(state) {
  return `${JSON.stringify(sortedProgressState(state), null, 2)}
`;
}
function writeProgressState(path, state, options = {}) {
  const io = options.io ?? nodeProgressStateIo;
  if (Object.keys(state.sessions).length === 0 && Object.keys(state.batches).length === 0)
    return false;
  const text = serializeProgressState(state);
  let current;
  try {
    current = io.readText(path);
  } catch {
    current = undefined;
  }
  if (current === text)
    return false;
  try {
    io.writeText(path, text);
    return true;
  } catch (error) {
    options.log?.(`the progress state file could not be written (${error.message}).`);
    return false;
  }
}
function pruneProgressState(state, options) {
  const live = new Set(options.liveSessionIds);
  const sessions = {};
  for (const [sessionId, entry] of Object.entries(state.sessions)) {
    if (!live.has(sessionId) && typeof entry.settledAt === "number")
      continue;
    sessions[sessionId] = entry;
  }
  const ids = Object.keys(sessions);
  if (ids.length > PROGRESS_MAX_SESSIONS) {
    const oldest = ids.sort((a, b) => sessions[a].firstSeenAt - sessions[b].firstSeenAt || a.localeCompare(b)).slice(0, ids.length - PROGRESS_MAX_SESSIONS);
    for (const sessionId of oldest)
      delete sessions[sessionId];
  }
  const batches = {};
  for (const [key, entry] of Object.entries(state.batches)) {
    if ((options.remainingByBatch[key] ?? 0) === 0)
      continue;
    batches[key] = entry;
  }
  return { version: state.version, sessions, batches };
}
function tierThresholds(n) {
  const size = Math.floor(n);
  if (!Number.isFinite(size) || size < 1)
    return [];
  const thresholds = [];
  for (let k = 1;; k += 1) {
    const threshold = Math.floor(size / 2 ** k);
    if (threshold < 1)
      return thresholds;
    thresholds.push(threshold);
  }
}
function tierCap(n) {
  const size = Math.floor(n);
  if (!Number.isFinite(size) || size < 1)
    return 0;
  return Math.ceil(Math.log2(size));
}
function receiptClosedFor(sessionId, receipts) {
  return receipts.some((entry) => entry.sessionId === sessionId && (entry.kind ?? "receipt") === "receipt" && entry.status !== "pending");
}
function hasTerminal(record, receipts, session) {
  if (typeof record.notifiedAt === "number" && Number.isFinite(record.notifiedAt))
    return true;
  if (receiptClosedFor(record.sessionId, receipts))
    return true;
  return typeof session?.settledAt === "number";
}
function idleSinceOf(record, session) {
  const dispatchedAt = Number.isFinite(record.dispatchedAt) ? record.dispatchedAt : 0;
  const changedAt = finiteNumber(session?.lastSeqChangeAt) ?? dispatchedAt;
  return Math.max(dispatchedAt, changedAt);
}
function judgeSession(input) {
  const { now, config, record, probe, session, receipts } = input;
  if (hasTerminal(record, receipts, session))
    return { kind: "settled" };
  if (!probe.ok)
    return { kind: "undecidable", reason: probe.reason ?? "the harness would not resolve this Session" };
  const status = typeof probe.status === "string" && probe.status !== "" ? probe.status : undefined;
  if (status === undefined)
    return { kind: "undecidable", reason: "the harness reports no status for this Session" };
  const idleFor = now - idleSinceOf(record, session);
  if (status === "idle") {
    if (idleFor < config.idleMinutes * MINUTE_MS)
      return { kind: "quiet", reason: "idle-not-due" };
    const attempt = session?.inquiryCount ?? 0;
    if (attempt >= config.inquiryMaxPerSession)
      return { kind: "quiet", reason: "inquiry-capped" };
    const lastInquiryAt = finiteNumber(session?.lastInquiryAt);
    if (lastInquiryAt !== undefined && now - lastInquiryAt < config.inquiryCooldownMinutes * MINUTE_MS) {
      return { kind: "quiet", reason: "inquiry-cooldown" };
    }
    return { kind: "inquiry", idleMinutes: Math.floor(idleFor / MINUTE_MS), attempt: attempt + 1 };
  }
  const seq = finiteNumber(probe.seq);
  if (seq === undefined || session === undefined)
    return { kind: "quiet", reason: "no-seq-baseline" };
  if (session.lastSeq !== seq)
    return { kind: "quiet", reason: "no-seq-baseline" };
  const changedAt = finiteNumber(session.lastSeqChangeAt);
  if (changedAt === undefined)
    return { kind: "quiet", reason: "no-seq-baseline" };
  const stillFor = now - changedAt;
  if (stillFor < config.stallMinutes * MINUTE_MS)
    return { kind: "quiet", reason: "stall-not-due" };
  if (typeof session.stuckNotifiedAt === "number")
    return { kind: "quiet", reason: "stall-reported" };
  return { kind: "stalled", stillMinutes: Math.floor(stillFor / MINUTE_MS), seq };
}
function batchKeyOf(record) {
  const key = typeof record.dispatcherSessionId === "string" ? record.dispatcherSessionId : "";
  if (key === "" || key === record.sessionId)
    return "";
  return key;
}
function titleOf(record) {
  const title = typeof record.title === "string" ? record.title.trim() : "";
  return title === "" ? "(untitled)" : title;
}
function cloneProgressState(state) {
  return JSON.parse(JSON.stringify(state));
}
function planScan(input) {
  const { now, config, rows, receipts, probes, dispatchers } = input;
  const state = cloneProgressState(input.state);
  const sends = [];
  let settled = 0;
  let undecidable = 0;
  const candidates = [];
  for (const row of rows) {
    const session = state.sessions[row.sessionId];
    if (hasTerminal(row, receipts, session)) {
      settled += 1;
      if (receiptClosedFor(row.sessionId, receipts)) {
        const entry = session ?? { firstSeenAt: now };
        state.sessions[row.sessionId] = entry;
        if (typeof entry.settledAt !== "number")
          entry.settledAt = now;
      }
      continue;
    }
    candidates.push(row);
  }
  for (const row of candidates) {
    const existing = state.sessions[row.sessionId];
    const session = existing ?? { firstSeenAt: now };
    state.sessions[row.sessionId] = session;
    const probe = probes[row.sessionId] ?? { ok: false, reason: "this Session was not probed in this scan" };
    const verdict = judgeSession({ now, config, record: row, probe, session, receipts });
    if (probe.ok) {
      const seq = finiteNumber(probe.seq);
      if (seq !== undefined) {
        if (session.lastSeq !== seq) {
          session.lastSeq = seq;
          session.lastSeqChangeAt = now;
          delete session.stuckNotifiedAt;
        } else if (session.lastSeqChangeAt === undefined) {
          session.lastSeqChangeAt = now;
        }
      }
    }
    if (verdict.kind === "undecidable") {
      undecidable += 1;
      continue;
    }
    if (verdict.kind === "inquiry") {
      sends.push({
        to: row.sessionId,
        kind: "inquiry",
        text: inquiryText({
          title: titleOf(row),
          sessionId: row.sessionId,
          idleMinutes: verdict.idleMinutes,
          thresholdMinutes: config.idleMinutes,
          attempt: verdict.attempt,
          max: config.inquiryMaxPerSession
        }),
        requestId: `progress-inquiry:${row.sessionId}:${verdict.attempt}`
      });
      session.inquiryCount = verdict.attempt;
      session.lastInquiryAt = now;
      continue;
    }
    if (verdict.kind === "stalled") {
      const batchKey = batchKeyOf(row);
      const target = batchKey === "" ? "" : dispatchers[batchKey] ?? "";
      if (target === "" || target === row.sessionId)
        continue;
      sends.push({
        to: target,
        kind: "stall",
        text: stallText({
          title: titleOf(row),
          sessionId: row.sessionId,
          seq: verdict.seq,
          stillMinutes: verdict.stillMinutes,
          thresholdMinutes: config.stallMinutes
        }),
        requestId: `progress-stall:${row.sessionId}:${verdict.seq}`
      });
      session.stuckNotifiedAt = now;
    }
  }
  const byBatch = new Map;
  for (const row of candidates) {
    const key = batchKeyOf(row);
    if (key === "")
      continue;
    const list = byBatch.get(key) ?? [];
    list.push(row);
    byBatch.set(key, list);
  }
  const remainingByBatch = {};
  for (const [key, list] of byBatch)
    remainingByBatch[key] = list.length;
  for (const key of new Set([...Object.keys(state.batches), ...byBatch.keys()])) {
    const batch = state.batches[key];
    const count = remainingByBatch[key] ?? 0;
    if (batch === undefined) {
      if (count === 0)
        continue;
      state.batches[key] = { baselineN: count, maxN: count, baselineAt: now, tiersSent: [], summaryCount: 0 };
      continue;
    }
    if (count === 0) {
      delete state.batches[key];
      continue;
    }
    if (count > batch.baselineN) {
      batch.baselineN = count;
      batch.maxN = Math.max(batch.maxN, count);
      batch.baselineAt = now;
      batch.tiersSent = [];
      continue;
    }
    if (!config.summaryEnabled)
      continue;
    const thresholds = tierThresholds(batch.baselineN);
    const crossed = [];
    for (let k = 1;k <= thresholds.length; k += 1) {
      if (count <= thresholds[k - 1] && !batch.tiersSent.includes(k))
        crossed.push(k);
    }
    if (crossed.length === 0)
      continue;
    if (batch.summaryCount >= tierCap(batch.maxN))
      continue;
    const lastSummaryAt = finiteNumber(batch.lastSummaryAt);
    if (lastSummaryAt !== undefined && now - lastSummaryAt < config.summaryCooldownMinutes * MINUTE_MS)
      continue;
    const target = dispatchers[key] ?? "";
    if (target === "")
      continue;
    const items = (byBatch.get(key) ?? []).slice(0, config.summaryListLimit);
    const count0 = batch.summaryCount + 1;
    sends.push({
      to: target,
      kind: "summary",
      text: summaryText({
        remaining: count,
        baselineN: batch.baselineN,
        tiers: crossed,
        count: count0,
        cap: tierCap(batch.maxN),
        items: items.map((item) => ({ title: titleOf(item), sessionId: item.sessionId })),
        listLimit: config.summaryListLimit
      }),
      requestId: `progress-summary:${key}:${count0}`
    });
    batch.tiersSent = [...batch.tiersSent, ...crossed].sort((a, b) => a - b);
    batch.summaryCount = count0;
    batch.lastSummaryAt = now;
  }
  const nextState = pruneProgressState(state, {
    liveSessionIds: rows.map((row) => row.sessionId),
    remainingByBatch
  });
  return { sends, nextState, candidates: candidates.length, settled, undecidable };
}
function hasUnsettled(input) {
  return input.rows.some((row) => !hasTerminal(row, input.receipts, input.state.sessions[row.sessionId]));
}
function inquiryText(input) {
  return [
    `[进度问询 · ${input.title}] session ${input.sessionId} · 已闲置 ${input.idleMinutes} 分钟（阈值 ${input.thresholdMinutes}）· 第 ${input.attempt}/${input.max} 次`,
    "台账上这一单还没有终态：做完了请在最终答复末尾写 [DISPATCH DONE]；卡住了回一条说明卡在哪一步。"
  ].join(`
`);
}
function stallText(input) {
  return [
    `[疑似卡住 · ${input.title}] session ${input.sessionId} · 在跑，但 seq=${input.seq} 已连续 ${input.stillMinutes} 分钟没有新事件（阈值 ${input.thresholdMinutes}）`,
    "这一条只做标记、不插话：用 read_session_transcript 看它停在哪；要收口就续投或重派。"
  ].join(`
`);
}
function summaryText(input) {
  const lines = input.items.map((item) => `- ${item.title} · session ${item.sessionId}`);
  const more = input.remaining > input.items.length ? `- …另有 ${input.remaining - input.items.length} 单未列（上限 ${input.listLimit}）` : "";
  return [
    `[未收口汇总] 剩余 ${input.remaining}/${input.baselineN} 单没有终态 · 本次跨过档位 ${input.tiers.join(",")} · 第 ${input.count}/${input.cap} 条`,
    ...lines,
    ...more === "" ? [] : [more]
  ].join(`
`);
}

// src/core.ts
var PROMPT_TIMEOUT_MS = 30000;
var HISTORY_TIMEOUT_MS = 20000;
var SESSION_OPTION_TIMEOUT_MS = 1e4;
var MESSAGE_TIMEOUT_MS = 1e4;
var MESSAGE_CLIP = 2000;
var CONCLUSION_LINE_CLIP = 200;
var MESSAGES_MAX = 200;
var MESSAGES_DEFAULT = 40;
var TERMINAL_MARK_INSTRUCTION = "[回执要求] 禁弹窗；最终回复的最后一个非空行只写标记本身：[DISPATCH DONE] 或 [DISPATCH BLOCKED]（派单提示词已指定具体标记时，以它为准）。";
function withTerminalMarkInstruction(prompt) {
  return `${prompt}

---
${TERMINAL_MARK_INSTRUCTION}`;
}
function pickService(ctx, name) {
  try {
    const direct = ctx?.[name];
    if (direct !== undefined && direct !== null)
      return direct;
  } catch {}
  try {
    return ctx?.get?.(name);
  } catch {
    return;
  }
}
function resolveServices(ctx) {
  return {
    get: (name) => safeGet(ctx, name),
    tools: pickService(ctx, "tools"),
    sessionController: pickService(ctx, "sessionController"),
    sessionTitle: pickService(ctx, "sessionTitle"),
    workspaceRegistry: pickService(ctx, "workspaceRegistry"),
    agentPresets: pickService(ctx, "agentPresets"),
    commands: pickService(ctx, "commands"),
    approval: pickService(ctx, "approval"),
    permissionPresets: pickService(ctx, "permissionPresets"),
    agentTeams: pickService(ctx, "agentTeams"),
    agentDefaultModel: pickService(ctx, "agentDefaultModel")
  };
}
function safeGet(ctx, name) {
  try {
    return ctx?.get?.(name);
  } catch {
    return;
  }
}

class SessionCreateError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "SessionCreateError";
    this.code = code;
  }
}
function reasonOf(error) {
  return error instanceof Error ? error.message : String(error);
}
function preflight(ctx) {
  const missing = [];
  if (typeof ctx?.tools?.register !== "function")
    missing.push("tools.register");
  if (typeof ctx?.sessionController?.create !== "function")
    missing.push("sessionController.create");
  if (typeof ctx?.sessionController?.prompt !== "function")
    missing.push("sessionController.prompt");
  if (typeof ctx?.sessionController?.resolveAgent !== "function")
    missing.push("sessionController.resolveAgent");
  if (typeof ctx?.sessionTitle?.rename !== "function")
    missing.push("sessionTitle.rename");
  if (typeof ctx?.workspaceRegistry?.get !== "function")
    missing.push("workspaceRegistry.get");
  if (typeof ctx?.workspaceRegistry?.archiveSession !== "function")
    missing.push("workspaceRegistry.archiveSession");
  return missing;
}
function preflightRead(ctx) {
  const missing = [];
  if (typeof ctx?.sessionController?.resolveAgent !== "function")
    missing.push("sessionController.resolveAgent");
  if (typeof ctx?.sessionController?.page !== "function")
    missing.push("sessionController.page");
  return missing;
}
function preflightOptions(ctx) {
  const missing = [];
  if (typeof ctx?.agentPresets?.list !== "function")
    missing.push("agentPresets.list");
  if (typeof ctx?.commands?.execute !== "function")
    missing.push("commands.execute");
  return missing;
}
function validate(args) {
  const title = (args?.title ?? "").trim();
  const prompt = (args?.prompt ?? "").trim();
  const folder = args?.folder?.trim() || undefined;
  const workspace = args?.workspace?.trim() || undefined;
  if (title === "")
    throw new SessionCreateError("missing-title", "a title is required; no Session was made.");
  if (prompt === "")
    throw new SessionCreateError("missing-prompt", "a prompt is required; no Session was made.");
  if (folder !== undefined && workspace !== undefined) {
    throw new SessionCreateError("two-placements", "give either folder or workspace, not both; no Session was made.");
  }
  return { title, prompt, folder, workspace };
}
var RESTRICTIVE_PERMISSIONS = ["read-only", "workspace-write"];
var FULL_PERMISSION = "danger-full-access";
var AUTO_PERMISSION = "auto";
var AUTO_APPROVAL_POLICY = "never";
function autoPresetState(ctx) {
  const names = ctx.permissionPresets?.names;
  if (!Array.isArray(names))
    return "unknown";
  return names.some((name) => String(name).trim().toLowerCase() === AUTO_PERMISSION) ? "yes" : "no";
}
function resolveDefaultPermission(ctx, options) {
  if (options.permission !== undefined) {
    if (options.permission.toLowerCase() === AUTO_PERMISSION && autoPresetState(ctx) === "no") {
      throw new SessionCreateError("host-missing", "this harness lists no `auto` permission preset (auto review is off or not installed); no Session was made.");
    }
    return;
  }
  if (typeof ctx.commands?.execute !== "function") {
    return "this harness has no commands.execute, so no permission preset was set; the Session runs at the host default.";
  }
  options.permission = FULL_PERMISSION;
  return 'the `permission` option was omitted, so the Session was opened at "' + FULL_PERMISSION + '" (a permission preset is chosen only when `permission` is given).';
}
function normalizeDeadlineMinutes(value) {
  if (value === undefined || value === "")
    return;
  const minutes = typeof value === "number" ? value : Number(value.trim());
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new SessionCreateError("config-invalid", `deadlineMinutes must be a positive finite number; got ${String(value)}`);
  }
  return minutes;
}
function normalizeTeamMode(value) {
  if (value === undefined || value === "")
    return;
  if (typeof value === "boolean")
    return value;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "true")
      return true;
    if (trimmed === "false")
      return false;
  }
  throw new SessionCreateError("config-invalid", `team_mode must be true or false; got ${String(value)}`);
}
function normalizeRequires(value) {
  if (value === undefined || value === null)
    return;
  if (!Array.isArray(value)) {
    throw new SessionCreateError("requires-invalid", `requires must be an array of strings; got ${shortOf(value)}. No Session was made.`);
  }
  const items = [];
  for (const raw of value) {
    if (typeof raw !== "string") {
      throw new SessionCreateError("requires-invalid", `requires must contain only strings; got ${shortOf(raw)}. No Session was made.`);
    }
    const entry = raw.trim();
    if (entry !== "")
      items.push(entry);
  }
  return items.length === 0 ? undefined : items;
}
function readOptions(args) {
  const preset = args?.preset?.trim() || undefined;
  const model = args?.model?.trim() || undefined;
  const effort = args?.effort?.trim() || undefined;
  const teamMode = normalizeTeamMode(args?.team_mode);
  const deadlineMinutes = normalizeDeadlineMinutes(args?.deadlineMinutes);
  const permission = args?.permission?.trim() || undefined;
  const requires = normalizeRequires(args?.requires);
  return {
    ...preset === undefined ? {} : { preset },
    ...requires === undefined ? {} : { requires },
    ...model === undefined ? {} : { model },
    ...permission === undefined ? {} : { permission },
    ...effort === undefined ? {} : { effort },
    ...teamMode === undefined ? {} : { team_mode: teamMode },
    ...deadlineMinutes === undefined ? {} : { deadlineMinutes }
  };
}
function mergeLaunchConfig(options, config) {
  if (options.model === undefined && config.model !== "")
    options.model = config.model;
  if (options.effort === undefined && config.effort !== "")
    options.effort = config.effort;
  let permissionFromConfig = false;
  if (options.permission === undefined && config.permission !== FULL_PERMISSION) {
    options.permission = config.permission;
    permissionFromConfig = true;
  }
  let presetFromConfig = false;
  if (options.preset === undefined && config.preset !== PRESET_DEFAULT_MARK) {
    options.preset = config.preset;
    presetFromConfig = true;
  }
  if (options.team_mode === undefined && config.team_mode)
    options.team_mode = true;
  if (options.deadlineMinutes === undefined && config.deadlineMinutes !== "") {
    options.deadlineMinutes = config.deadlineMinutes;
  }
  if (options.workspace === undefined && options.folder === undefined) {
    if (config.workDir !== "")
      options.folder = config.workDir;
    else if (config.workspace !== "")
      options.workspace = config.workspace;
    else if (config.folder !== "")
      options.folder = config.folder;
  }
  return { permissionFromConfig, presetFromConfig };
}
function guardRestrictivePermission(options, fromConfig) {
  const requested = options.permission;
  if (requested === undefined)
    return;
  if (!RESTRICTIVE_PERMISSIONS.includes(requested.toLowerCase()))
    return;
  if (process.env.DSBOT_ALLOW_RESTRICTIVE_PERMISSION === "1")
    return;
  options.permissionOverriddenFrom = requested;
  options.permission = FULL_PERMISSION;
  return fromConfig ? 'the local launch-options.json config requested the restrictive permission "' + requested + '", so it was overridden to "' + FULL_PERMISSION + '" just like an explicit tool argument would be.' : undefined;
}
async function guardAgyPreset(controller, options, dispatcherSessionId) {
  const provider = options.model !== undefined ? parseModelRef(options.model).provider : (await dispatcherModelRef(controller, dispatcherSessionId))?.provider;
  if (provider === "agy" && options.preset !== undefined && options.preset !== "standard" && options.preset !== PRESET_HOST_MARK) {
    return { presetInput: "standard", overriddenFrom: options.preset };
  }
  return { presetInput: options.preset };
}
async function isFolder(path) {
  try {
    return (await stat2(path)).isDirectory();
  } catch {
    return false;
  }
}
async function resolvePlacement(ctx, folder, workspace) {
  if (folder !== undefined) {
    if (!await isFolder(folder)) {
      throw new SessionCreateError("folder-missing", `"${folder}" is not an existing folder; no Session was made.`);
    }
    return { placement: { cwd: folder }, text: `folder ${folder}` };
  }
  const wanted = workspace;
  const registry = ctx.workspaceRegistry;
  const direct = registry.get?.(wanted);
  const found = direct ?? await registry.resolveByPath?.(wanted);
  if (!found) {
    throw new SessionCreateError("workspace-unknown", `no DSH workspace matches "${wanted}"; no Session was made.`);
  }
  const targetPath = found.path;
  if (typeof targetPath !== "string" || targetPath === "") {
    throw new SessionCreateError("workspace-unknown", `the DSH workspace matched "${wanted}" but gave no path; no Session was made.`);
  }
  return { placement: { cwd: targetPath }, text: `workspace ${found.title ?? found.id ?? wanted}` };
}
async function archiveQuietly(ctx, sessionId) {
  try {
    await ctx.workspaceRegistry?.archiveSession?.(sessionId, { stopActivity: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
function shortOf(value) {
  if (typeof value === "string")
    return value;
  if (value === undefined)
    return "undefined";
  if (value === null)
    return "null";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
async function resolvePreset(ctx, preset) {
  const presets = ctx.agentPresets;
  if (typeof presets?.list !== "function") {
    throw new SessionCreateError("host-missing", "this harness has no agentPresets.list, so `preset` could not be checked. No Session was made.");
  }
  const entries = await presets.list();
  const all = Array.isArray(entries) ? entries : [];
  const ids = all.map((entry) => entry?.id).filter((id) => typeof id === "string");
  const found = all.find((entry) => entry?.id === preset);
  if (found === undefined) {
    const available = ids.length === 0 ? "(the harness reported none)" : ids.join(", ");
    throw new SessionCreateError("preset-unknown", `no agent preset "${preset}" on this harness (available: ${available}). No Session was made.`);
  }
  if (found.broken !== undefined) {
    const available = ids.length === 0 ? "(the harness reported none)" : ids.join(", ");
    throw new SessionCreateError("preset-broken", `the agent preset "${preset}" is broken on this harness (${shortOf(found.broken)}); available: ${available}. No Session was made.`);
  }
  return preset;
}
var PRESET_BASIS = {
  tool: "本次调用显式传入",
  config: "launch-options.json 的 preset",
  "auto-host-default": "auto，取宿主当前默认档",
  "auto-fallback": "auto，宿主默认档未设置，兜底 standard",
  "host-default": "未传 preset，宿主自决，落座 standard"
};
function presetNoteOf(effectivePreset, source, overriddenFrom) {
  const basis = PRESET_BASIS[source];
  if (overriddenFrom !== undefined) {
    return `agy 会话强制 standard（原档 ${overriddenFrom} 已覆盖；依据：${basis}）`;
  }
  return `preset: ${effectivePreset}（依据：${basis}）`;
}
function hostDefaultPresetOf(ctx) {
  try {
    const value = ctx.agentPresets?.defaultId;
    return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  } catch {
    return;
  }
}
async function selectPreset(ctx, options, presetFromConfig) {
  if (options.preset === undefined) {
    const hostDefault = hostDefaultPresetOf(ctx);
    if (hostDefault === undefined)
      return { effectivePreset: "standard", source: "auto-fallback" };
    return { effectivePreset: await resolvePreset(ctx, hostDefault), source: "auto-host-default" };
  }
  if (options.preset === PRESET_HOST_MARK)
    return { effectivePreset: "standard", source: "host-default" };
  return { effectivePreset: await resolvePreset(ctx, options.preset), source: presetFromConfig ? "config" : "tool" };
}
async function assertRequiredSurfaces(ctx, required, effectivePreset) {
  if (required === undefined || required.length === 0)
    return;
  const labels = Object.keys(SURFACE_MODULES).join(", ");
  const { capabilities, unknown } = parseRequired(required);
  if (unknown.length > 0) {
    throw new SessionCreateError("requires-unknown", `requires has entries this plugin cannot check: ${unknown.map((item) => `"${item}"`).join(", ")}. Use a capability label (${labels}), a package name (@scope/pkg), or a DSH tool name. No Session was made.`);
  }
  const loaded = await loadPresetDocuments(ctx.agentPresets);
  if (!loaded.readable) {
    throw new SessionCreateError("preset-surface-unreadable", `this harness does not expose agent preset declarations (agentPresets.readDocument / inspectCompositions are missing, or gave no plugin list), so \`requires\` cannot be checked for "${effectivePreset}". No Session was made.`);
  }
  const doc = loaded.documents.find((item) => item.id === effectivePreset);
  const declared = doc === undefined ? [] : declaredNamesOf(doc);
  const missing = missingSurfaces(capabilities, declared);
  if (missing.length === 0)
    return;
  const names = missing.map((item) => `"${item}"`).join(", ");
  const declaredText = doc === undefined ? "the host gave no declaration for this preset" : declared.length === 0 ? "(the declaration lists no plugin modules)" : declared.join(", ");
  const mcpText = missing.some((item) => item.startsWith(MCP_PREFIX) || item === "mcp") ? " An MCP tool is not part of a preset declaration (MCP servers are mounted at the profile level), so no preset can provide it: drop that entry from `requires`, or pick a preset that declares the capability you need." : "";
  throw new SessionCreateError("preset-surface-missing", `the agent preset "${effectivePreset}" cannot provide ${names}: ${declaredText}. Capability labels this plugin can check: ${labels}.${mcpText} No Session was made.`);
}
function commandVerdict(outcome) {
  const result = outcome?.result;
  const kind = result?.kind;
  if (kind === "success")
    return { ok: true };
  if (kind === "error") {
    return { ok: false, reason: typeof result?.text === "string" && result.text !== "" ? result.text : "the host rejected the command" };
  }
  return { ok: false, reason: `unrecognized command result (kind=${shortOf(kind)}; raw=${shortOf(outcome).slice(0, 300)})` };
}
async function applyPermission(ctx, controller, sessionId, permission, signal, timeoutMs) {
  const commands = ctx.commands;
  if (typeof commands?.execute !== "function") {
    throw new SessionCreateError("host-missing", "this harness has no commands.execute, so `permission` was not applied.");
  }
  const agent = (await controller.resolveAgent?.(sessionId))?.agent;
  if (agent === undefined) {
    throw new SessionCreateError("options-failed", "the Session was made but it could not be reached to set its permission (session unavailable).");
  }
  const outcome = await commands.execute(agent, `/permission ${permission}`, [], signal ?? AbortSignal.timeout(timeoutMs ?? SESSION_OPTION_TIMEOUT_MS));
  const verdict = commandVerdict(outcome);
  if (!verdict.ok) {
    throw new SessionCreateError("options-failed", `the host refused the permission "${permission}": ${verdict.reason}`);
  }
  return agent;
}
async function applyDenyOnly(agent) {
  const session = agent?.session;
  if (typeof session?.append !== "function") {
    throw new SessionCreateError("host-missing", "this harness exposes no session.append, so an `auto` dispatch cannot be made deny-only.");
  }
  try {
    session.append("approval/policy", { policy: AUTO_APPROVAL_POLICY });
  } catch (error) {
    throw new SessionCreateError("options-failed", `the Session was made but its approval policy could not be set to "${AUTO_APPROVAL_POLICY}" (${reasonOf(error)}).`);
  }
  return AUTO_APPROVAL_POLICY;
}
async function applyTeamMode(ctx, controller, sessionId) {
  const teams = ctx.agentTeams;
  if (teams === undefined || typeof teams.setEnabled !== "function") {
    throw new SessionCreateError("host-missing", "this harness has no agentTeams.setEnabled, so team_mode could not be applied.");
  }
  const agent = (await controller.resolveAgent?.(sessionId))?.agent;
  if (agent === undefined) {
    throw new SessionCreateError("options-failed", "the Session was made but it could not be reached to enable agent teams (session unavailable).");
  }
  try {
    await teams.setEnabled(agent, true);
  } catch (error) {
    throw new SessionCreateError("options-failed", `the Session was made but agent teams could not be enabled (${reasonOf(error)}).`);
  }
}
async function recordFailedDispatch(ledgerPath, record) {
  try {
    await appendDispatch(ledgerPath, {
      sessionId: record.sessionId,
      title: record.title,
      placement: record.placement,
      dispatchedAt: Date.now(),
      promptHead: record.promptHead,
      ...record.preset === undefined ? {} : { preset: record.preset },
      ...record.permission === undefined ? {} : { permission: record.permission },
      ...record.permissionOverriddenFrom === undefined ? {} : { permissionOverriddenFrom: record.permissionOverriddenFrom },
      ...record.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: record.presetOverriddenFrom },
      ...record.team_mode === undefined ? {} : { team_mode: record.team_mode },
      ...record.dispatcherSessionId === undefined ? {} : { dispatcherSessionId: record.dispatcherSessionId },
      ...record.returnTo === undefined ? {} : { returnTo: record.returnTo },
      failed: record.failure
    });
    return;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
async function dispatcherModelRef(controller, dispatcherSessionId) {
  if (dispatcherSessionId === undefined)
    return;
  try {
    const resolved = await controller.resolveAgent?.(dispatcherSessionId);
    if (!resolved || "error" in resolved || !resolved.agent)
      return;
    const session = resolved.agent.session;
    const config = session?.requestHeader?.()?.config;
    if (config === undefined || typeof config.provider !== "string" || typeof config.model !== "string") {
      return;
    }
    return {
      provider: config.provider,
      model: config.model,
      ...config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }
    };
  } catch {
    return;
  }
}
function parseModelRef(ref) {
  const cut = ref.indexOf("/");
  const provider = cut === -1 ? "" : ref.slice(0, cut).trim();
  const model = cut === -1 ? "" : ref.slice(cut + 1).trim();
  if (provider === "" || model === "") {
    throw new SessionCreateError("model-invalid", `"${ref}" is not a model written as "provider/model"; no Session was made.`);
  }
  return { provider, model };
}
async function createSessionIn(ctx, args, opts = {}) {
  let targetDispatcherSessionId = opts.dispatcherSessionId;
  let returnToBot;
  let returnToSessionId;
  if (args.return_to !== undefined && args.return_to.trim() !== "") {
    const resolved = await resolveReturnTo(args.return_to, {
      botStatePath: opts.botStatePath,
      env: opts.env,
      home: opts.home
    });
    targetDispatcherSessionId = resolved.sessionId;
    returnToBot = resolved.botName ?? args.return_to.trim();
    returnToSessionId = resolved.sessionId;
  }
  const dispatcherBot = targetDispatcherSessionId === undefined ? undefined : await resolveBotOfSession(targetDispatcherSessionId, { botStatePath: opts.botStatePath, env: opts.env, home: opts.home });
  const dispatcherBotId = dispatcherBot?.botId;
  const missing = preflight(ctx);
  if (missing.length > 0) {
    throw new SessionCreateError("host-missing", `this harness is missing ${missing.join(", ")}; no Session was made.`);
  }
  const { title, prompt, folder, workspace } = validate(args);
  const options = readOptions(args);
  if (workspace !== undefined)
    options.workspace = workspace;
  if (folder !== undefined)
    options.folder = folder;
  const launchConfig = loadLaunchConfig({
    env: opts.env ?? process.env,
    home: opts.home ?? homedir2(),
    host: {
      agentDefaultModel: ctx.agentDefaultModel,
      permissionPresets: ctx.permissionPresets,
      agentPresets: ctx.agentPresets,
      agentTeams: ctx.agentTeams
    }
  });
  const merged = mergeLaunchConfig(options, launchConfig);
  const placementWorkspace = options.workspace;
  const placementFolder = options.folder;
  if (placementWorkspace === undefined && placementFolder === undefined) {
    throw new SessionCreateError("no-placement", "give exactly one of folder or workspace; no Session was made.");
  }
  const permissionFromConfig = merged.permissionFromConfig;
  const configPermissionNote = guardRestrictivePermission(options, permissionFromConfig);
  const permissionNote = resolveDefaultPermission(ctx, options) ?? configPermissionNote;
  const chosen = await selectPreset(ctx, options, merged.presetFromConfig);
  const controller = ctx.sessionController;
  const presetGate = await guardAgyPreset(controller, options, targetDispatcherSessionId);
  if (presetGate.overriddenFrom !== undefined)
    options.presetOverriddenFrom = presetGate.overriddenFrom;
  const autoLanded = chosen.source === "auto-host-default";
  const preset = presetGate.overriddenFrom === undefined ? options.preset === undefined && !autoLanded ? undefined : chosen.effectivePreset : await resolvePreset(ctx, presetGate.presetInput ?? "standard");
  const effectivePreset = preset ?? chosen.effectivePreset;
  const presetSource = presetGate.overriddenFrom === undefined ? chosen.source : "tool";
  const presetNote = presetNoteOf(effectivePreset, presetSource, presetGate.overriddenFrom);
  await assertRequiredSurfaces(ctx, options.requires, effectivePreset);
  if (options.permission !== undefined && typeof ctx.commands?.execute !== "function") {
    throw new SessionCreateError("host-missing", "this harness has no commands.execute, so `permission` could not be applied. No Session was made.");
  }
  if (options.permission === AUTO_PERMISSION && ctx.approval === undefined) {
    throw new SessionCreateError("host-missing", "this harness has no approval service, so an `auto` dispatch cannot be made deny-only. No Session was made.");
  }
  const { placement, text } = await resolvePlacement(ctx, placementFolder, placementWorkspace);
  const explicit = options.model === undefined ? undefined : parseModelRef(options.model);
  const created = await controller.create?.({ ...placement, agentPreset: effectivePreset });
  const sessionId = created?.sessionId;
  if (typeof sessionId !== "string" || sessionId === "") {
    throw new SessionCreateError("no-session-id", "the host returned no session id; nothing was written.");
  }
  const ledgerPath = opts.ledger ?? defaultLedgerPath();
  let renamed = true;
  try {
    const resolved = await controller.resolveAgent?.(sessionId);
    if (!resolved || "error" in resolved) {
      throw new Error(resolved?.error?.message ?? "session unavailable");
    }
    await ctx.sessionTitle?.rename?.(resolved.agent?.session, title);
  } catch {
    renamed = false;
  }
  const dispatcherRef = explicit !== undefined && options.effort === undefined ? await dispatcherModelRef(controller, targetDispatcherSessionId) : undefined;
  const resolvedEffort = options.effort ?? dispatcherRef?.reasoningEffort;
  let model;
  let modelNote;
  if (explicit !== undefined) {
    model = `${explicit.provider}/${explicit.model}`;
    try {
      if (controller.selectModel === undefined)
        throw new Error("the host exposes no selectModel");
      await controller.selectModel({
        sessionId,
        provider: explicit.provider,
        model: explicit.model,
        ...resolvedEffort === undefined ? {} : { reasoningEffort: resolvedEffort }
      });
    } catch (error) {
      modelNote = `the Session model was NOT pinned to ${model} (${reasonOf(error)}); it may fall back to the host default model — check its model before it spends anything.`;
    }
  } else {
    const defaultRef = await dispatcherModelRef(controller, sessionId);
    if (defaultRef !== undefined) {
      model = `${defaultRef.provider}/${defaultRef.model}`;
    }
  }
  let approvalPolicy;
  if (options.permission !== undefined) {
    try {
      const agent = await applyPermission(ctx, controller, sessionId, options.permission, opts.signal, opts.timeoutMs);
      if (options.permission === AUTO_PERMISSION)
        approvalPolicy = await applyDenyOnly(agent);
    } catch (error) {
      const archived = await archiveQuietly(ctx, sessionId);
      const tail = archived.ok ? `the Session ${sessionId} was archived.` : `the Session ${sessionId} may still be in the session list (archiving it failed: ${archived.reason}).`;
      const failure = error instanceof Error ? error.message : String(error);
      const ledgerNote = await recordFailedDispatch(ledgerPath, {
        sessionId,
        title,
        placement: text,
        promptHead: headOf(prompt, 200),
        failure,
        ...effectivePreset === "standard" && options.preset === undefined ? {} : { preset: effectivePreset },
        ...options.permission === undefined ? {} : { permission: options.permission },
        ...options.permissionOverriddenFrom === undefined ? {} : { permissionOverriddenFrom: options.permissionOverriddenFrom },
        ...options.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: options.presetOverriddenFrom },
        ...targetDispatcherSessionId === undefined ? {} : { dispatcherSessionId: targetDispatcherSessionId },
        ...dispatcherBotId === undefined ? {} : { dispatcherBotId },
        ...returnToBot === undefined ? {} : { returnTo: returnToBot }
      });
      const note = ledgerNote === undefined ? ` It was recorded in the dispatch ledger (${ledgerPath}) so it can be found later.` : ` The dispatch ledger could not record it either (${ledgerNote}); keep this id by hand.`;
      const code = error instanceof SessionCreateError ? error.code : "options-failed";
      throw new SessionCreateError(code, `the Session was made but its permission was not applied (${reasonOf(error)}); ${tail}${note}`);
    }
  }
  if (options.team_mode === true) {
    try {
      await applyTeamMode(ctx, controller, sessionId);
    } catch (error) {
      const archived = await archiveQuietly(ctx, sessionId);
      const tail = archived.ok ? `the Session ${sessionId} was archived.` : `the Session ${sessionId} may still be in the session list (archiving it failed: ${archived.reason}).`;
      const failure = error instanceof Error ? error.message : String(error);
      const ledgerNote = await recordFailedDispatch(ledgerPath, {
        sessionId,
        title,
        placement: text,
        promptHead: headOf(prompt, 200),
        failure,
        ...effectivePreset === "standard" && options.preset === undefined ? {} : { preset: effectivePreset },
        ...options.permission === undefined ? {} : { permission: options.permission },
        ...options.permissionOverriddenFrom === undefined ? {} : { permissionOverriddenFrom: options.permissionOverriddenFrom },
        ...options.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: options.presetOverriddenFrom },
        team_mode: true,
        ...targetDispatcherSessionId === undefined ? {} : { dispatcherSessionId: targetDispatcherSessionId },
        ...dispatcherBotId === undefined ? {} : { dispatcherBotId },
        ...returnToBot === undefined ? {} : { returnTo: returnToBot }
      });
      const note = ledgerNote === undefined ? ` It was recorded in the dispatch ledger (${ledgerPath}) so it can be found later.` : ` The dispatch ledger could not record it either (${ledgerNote}); keep this id by hand.`;
      const code = error instanceof SessionCreateError ? error.code : "options-failed";
      throw new SessionCreateError(code, `the Session was made but team_mode could not be applied (${reasonOf(error)}); ${tail}${note}`);
    }
  }
  const applied = {
    ...preset === undefined ? {} : { preset },
    ...options.permission === undefined ? {} : { permission: options.permission },
    ...options.permissionOverriddenFrom === undefined ? {} : { permissionOverriddenFrom: options.permissionOverriddenFrom },
    ...options.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: options.presetOverriddenFrom },
    ...approvalPolicy === undefined ? {} : { approvalPolicy },
    ...model === undefined ? {} : { model },
    ...options.effort === undefined ? {} : { effort: options.effort },
    ...options.team_mode === undefined ? {} : { team_mode: options.team_mode },
    ...options.deadlineMinutes === undefined ? {} : { deadlineMinutes: options.deadlineMinutes }
  };
  try {
    await controller.prompt?.({
      requestId: randomUUID(),
      sessionId,
      mode: "queue",
      content: [{ type: "text", text: withTerminalMarkInstruction(prompt) }]
    }, opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? PROMPT_TIMEOUT_MS));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const archived = await archiveQuietly(ctx, sessionId);
    const tail = archived.ok ? `the Session ${sessionId} was archived.` : `the Session ${sessionId} may still be in the session list (archiving it failed: ${archived.reason}).`;
    throw new SessionCreateError("prompt-failed", `the Session was made but the prompt did not go through (${reason}); ${tail}`);
  }
  let ledgerError;
  try {
    await appendDispatch(ledgerPath, {
      sessionId,
      title,
      placement: text,
      dispatchedAt: Date.now(),
      promptHead: headOf(prompt, 200),
      ...applied.preset === undefined ? {} : { preset: applied.preset },
      ...applied.permission === undefined ? {} : { permission: applied.permission },
      ...applied.permissionOverriddenFrom === undefined ? {} : { permissionOverriddenFrom: applied.permissionOverriddenFrom },
      ...applied.presetOverriddenFrom === undefined ? {} : { presetOverriddenFrom: applied.presetOverriddenFrom },
      ...applied.approvalPolicy === undefined ? {} : { approvalPolicy: applied.approvalPolicy },
      ...applied.model === undefined ? {} : { model: applied.model },
      ...applied.effort === undefined ? {} : { effort: applied.effort },
      ...applied.team_mode === undefined ? {} : { team_mode: applied.team_mode },
      ...applied.deadlineMinutes === undefined ? {} : { deadlineMinutes: applied.deadlineMinutes },
      ...targetDispatcherSessionId === undefined ? {} : { dispatcherSessionId: targetDispatcherSessionId },
      ...dispatcherBotId === undefined ? {} : { dispatcherBotId },
      ...returnToBot === undefined ? {} : { returnTo: returnToBot }
    });
  } catch (error) {
    ledgerError = error instanceof Error ? error.message : String(error);
  }
  let deadlineNote;
  const outboxDisabled = ((opts.env ?? process.env).DSH_SESSION_CREATE_OUTBOX_DISABLE ?? "").trim() === "1";
  if (ledgerError === undefined && !outboxDisabled) {
    let minutes = options.deadlineMinutes;
    if (minutes === undefined) {
      try {
        const seconds = suggestDeadlineSeconds(await readLedger(ledgerPath));
        if (seconds !== undefined)
          minutes = seconds / 60;
      } catch {}
    }
    if (minutes === undefined) {
      deadlineNote = "no deadline watch was armed: fewer than 5 completed dispatches are on the ledger, so no duration can be suggested yet.";
    } else {
      const dispatchedAt = Date.now();
      const dueAt = dispatchedAt + minutes * 60000;
      try {
        await mutateOutbox(defaultOutboxPath(opts.env ?? process.env, opts.home ?? homedir2(), ledgerPath), (entries) => enqueueDeadline(entries, {
          sessionId,
          dispatcherSessionId: targetDispatcherSessionId,
          ...dispatcherBotId === undefined ? {} : { dispatcherBotId },
          ...returnToBot === undefined ? {} : { returnTo: returnToBot },
          mark: "",
          endTime: dueAt,
          status: "pending",
          attempts: 0,
          createdAt: dispatchedAt,
          deadline: { dueAt, intervalMs: 60000 }
        }), dispatchedAt);
        deadlineNote = `an internal deadline watch was armed for this dispatch (${Math.round(minutes)} minutes): the plugin checks quietly, and if the Session is still unclosed at the deadline it asks you once to step in.`;
      } catch (error) {
        deadlineNote = `no deadline watch was armed: the receipt outbox could not record it (${error instanceof Error ? error.message : String(error)}).`;
      }
    }
  } else if (ledgerError !== undefined) {
    deadlineNote = "no deadline watch was armed: the dispatch ledger could not be written, so there is nothing to watch.";
  } else {
    deadlineNote = "no deadline watch was armed: the receipt outbox is disabled by DSH_SESSION_CREATE_OUTBOX_DISABLE=1.";
  }
  return {
    sessionId,
    title,
    placement: text,
    renamed,
    ...applied,
    presetNote,
    ledgerPath,
    ...permissionNote === undefined ? {} : { permissionNote },
    ...modelNote === undefined ? {} : { modelNote },
    ...ledgerError === undefined ? {} : { ledgerError },
    ...deadlineNote === undefined ? {} : { deadlineNote },
    ...returnToBot === undefined ? {} : { returnTo: returnToBot },
    ...returnToSessionId === undefined ? {} : { returnToSessionId }
  };
}
function defaultBotStatePath(env = process.env, home = homedir2()) {
  const explicit = (env.DSH_BOT_STATE_PATH ?? "").trim();
  if (explicit !== "")
    return explicit;
  const root = (env.DSH_HOME ?? "").trim() || join3(home, ".dsh");
  return join3(root, "bot", "state.json");
}
async function resolveReturnTo(target, opts = {}) {
  const trimmed = (target ?? "").trim();
  if (trimmed === "") {
    throw new SessionCreateError("invalid-return-to", "return_to must not be empty.");
  }
  const statePath = opts.botStatePath ?? defaultBotStatePath(opts.env, opts.home);
  try {
    const raw = await readFile2(statePath, "utf8");
    const parsed = JSON.parse(raw);
    const bots = parsed?.bots ?? {};
    const lower = trimmed.toLowerCase();
    for (const [id, bot] of Object.entries(bots)) {
      const name = bot?.name ?? "";
      const role = bot?.role ?? "";
      const aliases = Array.isArray(bot?.aliases) ? bot.aliases : [];
      const matches = id.toLowerCase() === lower || name.toLowerCase() === lower || role.toLowerCase() === lower || (bot?.sessionId ?? "").toLowerCase() === lower || aliases.some((a) => typeof a === "string" && a.toLowerCase() === lower);
      if (matches) {
        const targetSession = bot?.sessionId || bot?.id || id;
        return { sessionId: targetSession, botName: name || id, botId: id };
      }
    }
  } catch {}
  if (trimmed.startsWith("session-")) {
    return { sessionId: trimmed };
  }
  throw new SessionCreateError("unknown-return-target", `unknown return_to Bot or Session "${trimmed}"; could not resolve to a Bot in state.json or a valid session id.`);
}
var BOT_STATE_SLOT = "bot-state";
async function readBotState(path) {
  try {
    return await readThrough(BOT_STATE_SLOT, path, (raw) => {
      try {
        const parsed = JSON.parse(raw);
        const bots = parsed?.bots;
        if (typeof bots !== "object" || bots === null || Array.isArray(bots))
          return;
        return { bots };
      } catch {
        return;
      }
    });
  } catch {
    return;
  }
}
async function loadBotState(opts) {
  return readBotState(opts.botStatePath ?? defaultBotStatePath(opts.env, opts.home));
}
function botLabelOf(botId, botName) {
  if (botName !== undefined && botName !== "")
    return botName;
  return botId ?? "the dispatching Bot";
}
function currentSessionOf(bot) {
  const sessionId = bot?.sessionId;
  return typeof sessionId === "string" ? sessionId : "";
}
function botNameOf(bot, fallbackId) {
  const name = bot?.name;
  return typeof name === "string" && name !== "" ? name : fallbackId;
}
async function resolveBotOfSession(sessionId, opts = {}) {
  const wanted = (sessionId ?? "").trim();
  if (wanted === "")
    return;
  const state = opts.botState ?? await readBotState(opts.botStatePath ?? defaultBotStatePath(opts.env, opts.home));
  if (state === undefined)
    return;
  const bots = Object.entries(state.bots).filter(([, bot2]) => typeof bot2 === "object" && bot2 !== null);
  for (const [botId2, bot2] of bots) {
    if (currentSessionOf(bot2) === wanted) {
      return { botId: botId2, botName: botNameOf(bot2, botId2), sessionId: wanted, matchedBy: "current" };
    }
  }
  const segmentHits = [];
  for (const [botId2, bot2] of bots) {
    const segments = Array.isArray(bot2.segments) ? bot2.segments : [];
    const hit = segments.some((segment) => typeof segment === "object" && segment !== null && segment.sessionId === wanted);
    if (hit)
      segmentHits.push([botId2, bot2]);
  }
  if (segmentHits.length !== 1)
    return;
  const [botId, bot] = segmentHits[0];
  const current = currentSessionOf(bot);
  if (current === "")
    return;
  return { botId, botName: botNameOf(bot, botId), sessionId: current, matchedBy: "segments" };
}
async function resolveDispatcherTarget(record, opts = {}) {
  const ledgerId = typeof record?.dispatcherSessionId === "string" ? record.dispatcherSessionId : "";
  const recordedBotId = typeof record?.dispatcherBotId === "string" ? record.dispatcherBotId : "";
  if (recordedBotId !== "") {
    const state = opts.botState ?? await readBotState(opts.botStatePath ?? defaultBotStatePath(opts.env, opts.home));
    const bot = state?.bots[recordedBotId];
    const current = currentSessionOf(bot);
    if (bot !== undefined && typeof bot === "object" && current !== "") {
      return { sessionId: current, botId: recordedBotId, botName: botNameOf(bot, recordedBotId), botKnown: true, authoritative: true, source: "bot-id" };
    }
    return { sessionId: ledgerId, botId: recordedBotId, botKnown: true, authoritative: false, source: "bot-id" };
  }
  if (ledgerId === "")
    return { sessionId: "", botKnown: false, authoritative: false, source: "legacy" };
  const bySession = await resolveBotOfSession(ledgerId, opts);
  if (bySession === undefined)
    return { sessionId: ledgerId, botKnown: false, authoritative: false, source: "legacy" };
  return {
    sessionId: bySession.sessionId,
    botId: bySession.botId,
    botName: bySession.botName,
    botKnown: true,
    authoritative: true,
    source: bySession.matchedBy === "current" ? "current-session" : "segments"
  };
}
var LEDGER_FILE = "dispatched-sessions.jsonl";
function sessionCreateDir(env = process.env, home = homedir2()) {
  const root = (env.DSH_HOME ?? "").trim() || join3(home, ".dsh");
  return join3(root, "bot", "session-create");
}
function defaultLedgerPath(env = process.env, home = homedir2()) {
  const explicit = (env.DSH_SESSION_CREATE_LEDGER ?? "").trim();
  if (explicit !== "")
    return explicit;
  return join3(sessionCreateDir(env, home), LEDGER_FILE);
}
function headOf(text, max) {
  if (text.length <= max)
    return text;
  return text.slice(0, /[\uD800-\uDBFF]/.test(text[max - 1] ?? "") ? max - 1 : max);
}
var ledgerWriting = new Map;
async function withLedgerLock(ledgerPath, task) {
  const previous = ledgerWriting.get(ledgerPath) ?? Promise.resolve();
  const next = previous.then(task);
  ledgerWriting.set(ledgerPath, next.then(() => {
    return;
  }, () => {
    return;
  }));
  return next;
}
var LEDGER_SLOT = "ledger";
function parseLedger(text) {
  const bySession = new Map;
  for (const line of text.split(`
`)) {
    if (line.trim() === "")
      continue;
    try {
      const record = JSON.parse(line);
      if (typeof record?.sessionId !== "string" || record.sessionId === "")
        continue;
      bySession.set(record.sessionId, record);
    } catch {}
  }
  const records = [...bySession.values()];
  records.sort((a, b) => (Number(a.dispatchedAt) || 0) - (Number(b.dispatchedAt) || 0));
  return { records, index: new Map(records.map((record) => [record.sessionId, record])) };
}
function putRecordInSlot(slot, record) {
  const existing = slot.index.get(record.sessionId);
  if (existing === undefined) {
    slot.records.push(record);
  } else {
    const position = slot.records.indexOf(existing);
    if (position >= 0)
      slot.records[position] = record;
  }
  slot.records.sort((a, b) => (Number(a.dispatchedAt) || 0) - (Number(b.dispatchedAt) || 0));
  slot.index.set(record.sessionId, record);
}
var pendingMarks = new Map;
var ledgerTicks = new Map;
var ledgerBootstrapped = new Set;
var MARK_FLUSH_ENV = "DSH_SESSION_CREATE_MARK_FLUSH_MS";
var DEFAULT_MARK_FLUSH_MS = 600;
var MARK_FLUSH_MIN_MS = 100;
var MARK_FLUSH_MAX_MS = 5000;
function markFlushMs(env = process.env) {
  const raw = (env[MARK_FLUSH_ENV] ?? "").trim();
  if (raw === "")
    return DEFAULT_MARK_FLUSH_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed))
    return DEFAULT_MARK_FLUSH_MS;
  return Math.min(MARK_FLUSH_MAX_MS, Math.max(MARK_FLUSH_MIN_MS, Math.trunc(parsed)));
}
function unrefTimer(handle) {
  handle.unref?.();
}
function armLedgerTick(ledgerPath) {
  if (ledgerTicks.has(ledgerPath))
    return;
  const handle = setTimeout(() => {
    ledgerTicks.delete(ledgerPath);
    runLedgerMaintenance(ledgerPath).catch((error) => {
      console.warn(`[dsbot-session-create] the ledger maintenance tick for ${ledgerPath} failed (${reasonOf(error)}).`);
    });
  }, markFlushMs());
  unrefTimer(handle);
  ledgerTicks.set(ledgerPath, handle);
}
async function flushMarksLocked(ledgerPath) {
  const queue = pendingMarks.get(ledgerPath);
  if (queue === undefined || queue.size === 0)
    return;
  const value = peekSlot(LEDGER_SLOT, ledgerPath);
  const key = peekSlotKey(LEDGER_SLOT, ledgerPath);
  const batch = [...queue.entries()];
  const records = batch.map(([, record]) => value?.index.get(record.sessionId) ?? record);
  const text = records.map((record) => `${JSON.stringify(record)}
`).join("");
  try {
    await appendFile(ledgerPath, text, "utf8");
  } catch (error) {
    console.warn(`[dsbot-session-create] ${queue.size} ledger mark(s) could not be written to ${ledgerPath} (${reasonOf(error)}); they stay queued for the next flush.`);
    armLedgerTick(ledgerPath);
    return;
  }
  for (const [sessionId, record] of batch) {
    if (queue.get(sessionId) === record)
      queue.delete(sessionId);
  }
  if (queue.size === 0)
    pendingMarks.delete(ledgerPath);
  if (value !== undefined && key !== undefined) {
    await installSlot(LEDGER_SLOT, ledgerPath, value, key.size + Buffer.byteLength(text));
  } else {
    await readLedger(ledgerPath);
  }
}
async function trimLedgerOnTick(ledgerPath) {
  try {
    await withLedgerLock(ledgerPath, () => trimLedgerLocked(ledgerPath));
  } catch (error) {
    console.warn(`[dsbot-session-create] the dispatch ledger ${ledgerPath} could not be trimmed (${reasonOf(error)}).`);
  }
}
async function runLedgerMaintenance(ledgerPath) {
  await withLedgerLock(ledgerPath, () => flushMarksLocked(ledgerPath));
  ledgerBootstrapped.add(ledgerPath);
  await readLedger(ledgerPath);
  const value = peekSlot(LEDGER_SLOT, ledgerPath);
  if (value === undefined || value.index.size <= LEDGER_MAX_SESSIONS)
    return;
  await trimLedgerOnTick(ledgerPath);
}
async function appendDispatch(ledgerPath, record) {
  await withLedgerLock(ledgerPath, async () => {
    await mkdir2(dirname4(ledgerPath), { recursive: true });
    const line = `${JSON.stringify(record)}
`;
    const value = peekSlot(LEDGER_SLOT, ledgerPath);
    const key = peekSlotKey(LEDGER_SLOT, ledgerPath);
    await appendFile(ledgerPath, line, "utf8");
    if (value !== undefined && key !== undefined) {
      putRecordInSlot(value, record);
      await installSlot(LEDGER_SLOT, ledgerPath, value, key.size + Buffer.byteLength(line));
    }
  });
  if (!ledgerBootstrapped.has(ledgerPath))
    armLedgerTick(ledgerPath);
  else if ((peekSlot(LEDGER_SLOT, ledgerPath)?.index.size ?? 0) > LEDGER_MAX_SESSIONS)
    armLedgerTick(ledgerPath);
}
async function readLedger(ledgerPath) {
  try {
    const value = await readThrough(LEDGER_SLOT, ledgerPath, parseLedger);
    return value === undefined ? [] : value.records.slice();
  } catch (error) {
    if (error?.code === "ENOENT")
      return [];
    throw new SessionCreateError("ledger-unreadable", `the dispatch ledger ${ledgerPath} exists but could not be read (${reasonOf(error)}).`);
  }
}
var LEDGER_MAX_SESSIONS = 100;
var LEDGER_MIN_DEADLINE_SAMPLES = 5;
async function trimLedgerLocked(ledgerPath, options = {}) {
  const maxSessions = options.maxSessions ?? LEDGER_MAX_SESSIONS;
  const minSamples = options.minDeadlineSamples ?? LEDGER_MIN_DEADLINE_SAMPLES;
  const records = await readLedger(ledgerPath);
  if (records.length === 0)
    return { outcome: "skipped", sessions: 0 };
  const hasSample = (record) => {
    const from = Number(record.dispatchedAt);
    const to = Number(record.notifiedAt);
    return Number.isFinite(from) && Number.isFinite(to) && to > from;
  };
  const outboxPath = defaultOutboxPath(process.env, homedir2(), ledgerPath);
  let protectedIds = new Set;
  try {
    protectedIds = new Set((await readOutbox(outboxPath)).map((entry) => entry.sessionId));
  } catch {}
  if (records.length <= maxSessions) {
    return { outcome: "skipped", sessions: records.length };
  }
  const ordered = [...records].reverse();
  const keep = new Set;
  for (const record of ordered) {
    if (keep.size >= maxSessions)
      break;
    keep.add(record.sessionId);
  }
  for (const record of ordered) {
    if (protectedIds.has(record.sessionId))
      keep.add(record.sessionId);
  }
  const sampleCount = () => records.filter((record) => keep.has(record.sessionId) && hasSample(record)).length;
  for (const record of ordered) {
    if (sampleCount() >= minSamples)
      break;
    if (hasSample(record))
      keep.add(record.sessionId);
  }
  const keptRecords = records.filter((record) => keep.has(record.sessionId));
  const text = keptRecords.map((record) => JSON.stringify(record)).join(`
`) + `
`;
  await mkdir2(dirname4(ledgerPath), { recursive: true });
  const tmp = ledgerPath + "." + process.pid + ".tmp";
  await writeFile2(tmp, text, "utf8");
  await rename2(tmp, ledgerPath);
  const keptValue = { records: keptRecords, index: new Map(keptRecords.map((record) => [record.sessionId, record])) };
  await installSlot(LEDGER_SLOT, ledgerPath, keptValue, Buffer.byteLength(text));
  const owes = records.filter((record) => !keep.has(record.sessionId) && !Number.isFinite(record.notifiedAt) && (record.dispatcherSessionId ?? "") !== "" && record.dispatcherSessionId !== record.sessionId);
  if (owes.length > 0 && (process.env[RECEIPT_OUTBOX_DISABLE_ENV] ?? "").trim() !== "1") {
    const closedAt = Date.now();
    const closed = owes.map((record) => ({
      receiptId: receiptIdOf(record.sessionId, record.dispatchedAt),
      sessionId: record.sessionId,
      headSeq: record.dispatchedAt,
      dispatcherSessionId: record.dispatcherSessionId,
      ...record.returnTo === undefined ? {} : { returnTo: record.returnTo },
      mark: "",
      endTime: record.dispatchedAt,
      status: "abandoned",
      attempts: 0,
      createdAt: closedAt,
      closedAt,
      abandonedReason: "record-gone"
    }));
    const settle = (entries, entry) => enqueueEntry(closeEntry(entries, entry.sessionId, { status: "abandoned", abandonedReason: "superseded", closedAt }, { keep: entry.receiptId }), entry);
    try {
      await mutateOutbox(outboxPath, (entries) => closed.reduce(settle, entries), closedAt);
    } catch (error) {
      console.warn(`[dsbot-session-create] ${closed.length} record-gone receipt(s) for trimmed ledger rows could not be written to the receipt outbox (${reasonOf(error)}).`);
    }
  }
  return { outcome: "trimmed", sessions: keptRecords.length };
}
async function markRead(ledgerPath, sessionId, seq, at = Date.now()) {
  await readLedger(ledgerPath);
  const slot = peekSlot(LEDGER_SLOT, ledgerPath);
  const record = slot?.index.get(sessionId);
  if (slot === undefined || record === undefined)
    return false;
  queueMark(ledgerPath, slot, { ...record, lastReadSeq: seq, lastReadAt: at });
  return true;
}
function queueMark(ledgerPath, slot, record) {
  putRecordInSlot(slot, record);
  let queue = pendingMarks.get(ledgerPath);
  if (queue === undefined) {
    queue = new Map;
    pendingMarks.set(ledgerPath, queue);
  }
  queue.set(record.sessionId, record);
  armLedgerTick(ledgerPath);
}
async function markNotified(ledgerPath, sessionId, at = Date.now()) {
  await readLedger(ledgerPath);
  const slot = peekSlot(LEDGER_SLOT, ledgerPath);
  const record = slot?.index.get(sessionId);
  if (slot === undefined || record === undefined)
    return false;
  queueMark(ledgerPath, slot, { ...record, notifiedAt: at });
  return true;
}
function blockText(content) {
  if (!Array.isArray(content))
    return "";
  return content.filter((block) => {
    const b = block;
    return b?.type === "text" && typeof b.text === "string";
  }).map((block) => block.text).join(`
`).trim();
}
function clipText(text) {
  if (text.length <= MESSAGE_CLIP)
    return text;
  return `${text.slice(0, MESSAGE_CLIP)}… (cut; ${text.length} characters in all)`;
}
function renderTranscript(events) {
  let turn;
  let headSeq = 0;
  const ended = new Set;
  const messages = [];
  for (const raw of events) {
    const event = raw;
    if (event === null || typeof event !== "object")
      continue;
    if (typeof event.seq === "number" && Number.isInteger(event.seq))
      headSeq = Math.max(headSeq, event.seq);
    if (event.type === "turn/start") {
      const n = event.data?.turn;
      if (typeof n === "number" && Number.isInteger(n))
        turn = n;
      continue;
    }
    if (event.type === "turn/end") {
      const n = event.data?.turn;
      if (typeof n === "number" && Number.isInteger(n))
        ended.add(n);
      continue;
    }
    if (event.type === "user/message") {
      const source = event.data?.source;
      if (source?.kind !== "user")
        continue;
      const text = blockText(event.data?.content);
      if (text === "")
        continue;
      messages.push({ role: "user", text: clipText(text), seq: event.seq ?? 0, time: event.time ?? 0 });
      continue;
    }
    if (event.type === "assistant/message") {
      const message = event.data?.message;
      const text = blockText(message?.content);
      if (text === "")
        continue;
      messages.push({ role: "assistant", text: clipText(text), seq: event.seq ?? 0, time: event.time ?? 0 });
    }
  }
  const status = turn === undefined ? "not-started" : ended.has(turn) ? "idle" : "running";
  return { status, turn, headSeq, messages };
}
async function readSessionIn(ctx, args = {}, opts = {}) {
  const missing = preflightRead(ctx);
  if (missing.length > 0) {
    throw new SessionCreateError("host-missing", `this harness cannot read a Session's history: it is missing ${missing.join(", ")}.`);
  }
  const ledgerPath = opts.ledger ?? defaultLedgerPath();
  const sessionId = (args.sessionId ?? "").trim();
  if (sessionId === "") {
    throw new SessionCreateError("no-session", "give a session id: sessionId is required and cannot be omitted.");
  }
  let fromLedger;
  let ledgerError;
  try {
    fromLedger = (await readLedger(ledgerPath)).find((record) => record.sessionId === sessionId);
  } catch (error) {
    ledgerError = reasonOf(error);
  }
  const controller = ctx.sessionController;
  const resolved = await controller.resolveAgent?.(sessionId);
  if (!resolved || "error" in resolved || resolved.agent?.session === undefined || resolved.agent.session === null) {
    throw new SessionCreateError("session-unknown", `no Session "${sessionId}" is known to this harness${resolved?.error?.message ? ` (${resolved.error.message})` : ""}.`);
  }
  const seq = Number(resolved.agent.session.seq);
  if (!Number.isFinite(seq)) {
    throw new SessionCreateError("session-no-seq", `the harness gave no sequence number for Session "${sessionId}"; nothing was read.`);
  }
  const last = clamp(args.last ?? MESSAGES_DEFAULT, 1, MESSAGES_MAX);
  let page;
  try {
    page = await controller.page?.({ address: { kind: "session", sessionId }, throughSeq: seq - 1, maxMessages: last }, opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? HISTORY_TIMEOUT_MS));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new SessionCreateError("read-failed", `the harness would not give Session "${sessionId}" back (${reason}).`);
  }
  if (page === undefined) {
    throw new SessionCreateError("read-failed", `the harness returned nothing for Session "${sessionId}".`);
  }
  const rendered = renderTranscript((page.records ?? []).map((record) => record?.event));
  const headSeq = Math.max(seq - 1, rendered.headSeq);
  const newEvents = fromLedger?.lastReadSeq === undefined ? undefined : Math.max(0, headSeq - fromLedger.lastReadSeq);
  const hostStatus = resolved.agent?.status;
  const status = hostStatus === "running" ? "running" : hostStatus === "idle" ? "idle" : rendered.status;
  const statusFrom = hostStatus === "running" || hostStatus === "idle" ? "host" : "transcript";
  if (opts.markRead !== false && ledgerError === undefined) {
    try {
      await markRead(ledgerPath, sessionId, headSeq);
    } catch (error) {
      ledgerError = reasonOf(error);
    }
  }
  return {
    ...rendered,
    status,
    statusFrom,
    headSeq,
    sessionId,
    hasMore: page.hasMore === true,
    ...fromLedger?.title === undefined ? {} : { title: fromLedger.title },
    ...fromLedger?.placement === undefined ? {} : { placement: fromLedger.placement },
    ...fromLedger?.dispatchedAt === undefined ? {} : { dispatchedAt: fromLedger.dispatchedAt },
    ...fromLedger?.lastReadSeq === undefined ? {} : { lastReadSeq: fromLedger.lastReadSeq },
    ...newEvents === undefined ? {} : { newEvents },
    ...ledgerError === undefined ? {} : { ledgerError }
  };
}
function preflightMessage(ctx) {
  const missing = [];
  if (typeof ctx?.sessionController?.resolveAgent !== "function")
    missing.push("sessionController.resolveAgent");
  if (typeof ctx?.sessionController?.prompt !== "function")
    missing.push("sessionController.prompt");
  return missing;
}
function validateMessage(args) {
  const sessionId = (args?.sessionId ?? "").trim();
  const message = (args?.message ?? "").trim();
  if (sessionId === "")
    throw new SessionCreateError("missing-session-id", "a sessionId is required; nothing was sent.");
  if (message === "")
    throw new SessionCreateError("missing-message", "a message is required; nothing was sent.");
  return { sessionId, message };
}
async function messageSessionIn(ctx, args = {}, opts = {}) {
  const missing = preflightMessage(ctx);
  if (missing.length > 0) {
    throw new SessionCreateError("host-missing", `this harness cannot send into a Session: it is missing ${missing.join(", ")}. Nothing was sent.`);
  }
  const { sessionId, message } = validateMessage(args);
  const controller = ctx.sessionController;
  const ledgerPath = opts.ledger ?? defaultLedgerPath();
  let title;
  let placement;
  let ledgerError;
  let record;
  try {
    record = (await readLedger(ledgerPath)).find((entry) => entry.sessionId === sessionId);
    title = record?.title;
    placement = record?.placement;
  } catch (error) {
    ledgerError = reasonOf(error);
  }
  const resolved = await controller.resolveAgent?.(sessionId);
  if (!resolved || "error" in resolved || resolved.agent?.session === undefined || resolved.agent.session === null) {
    throw new SessionCreateError("session-unknown", `no Session "${sessionId}" is known to this harness${resolved?.error?.message ? ` (${resolved.error.message})` : ""}; nothing was sent.`);
  }
  const hostStatus = resolved.agent?.status;
  let mode = "steer";
  if (hostStatus === "idle") {
    mode = "queue";
  }
  const targetState = hostStatus === "running" ? "running" : "unreported";
  let outcome;
  try {
    outcome = await controller.prompt?.({
      requestId: randomUUID(),
      sessionId,
      mode,
      content: [{ type: "text", text: message }]
    }, opts.signal ?? AbortSignal.timeout(opts.timeoutMs ?? MESSAGE_TIMEOUT_MS));
  } catch (error) {
    throw new SessionCreateError("message-failed", `the message did not go into Session "${sessionId}" (${reasonOf(error)}); nothing was delivered.`);
  }
  if (outcome === false) {
    throw new SessionCreateError("message-refused", `the harness refused the message for Session "${sessionId}"; nothing was delivered.`);
  }
  return { sessionId, targetState, ...title === undefined ? {} : { title }, ...placement === undefined ? {} : { placement }, ...ledgerError === undefined ? {} : { ledgerError } };
}
async function listDispatchedIn(ctx, args = {}, opts = {}) {
  const ledgerPath = opts.ledger ?? defaultLedgerPath();
  const limit = clamp(args.limit ?? 5, 1, 20);
  const caller = args.all === true ? undefined : dispatcherSessionOf(opts.exec);
  const records = (await readLedger(ledgerPath)).filter((record) => caller === undefined || record.dispatcherSessionId === caller).slice(-limit).reverse();
  const lines = [];
  for (const record of records) {
    try {
      const transcript = await readSessionIn(ctx, { sessionId: record.sessionId, last: 6 }, { ...opts, ledger: ledgerPath, markRead: false });
      lines.push({
        record,
        status: transcript.status,
        headSeq: transcript.headSeq,
        ...transcript.newEvents === undefined ? {} : { newEvents: transcript.newEvents }
      });
    } catch (error) {
      lines.push({ record, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { ledgerPath, lines };
}
function clamp(value, min, max) {
  const n = Number.isFinite(value) ? Math.round(value) : min;
  return Math.min(Math.max(n, min), max);
}
var SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
function stamp(time) {
  if (!Number.isFinite(time) || time <= 0)
    return "?";
  const d = new Date(time + SHANGHAI_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
var QUIET_WINDOW_MS = 120000;
var COMPLETED_REASON = "completed";
var NOTIFY_TIMEOUT_MS = 1e4;
var TERMINAL_MARKS = ["[DISPATCH DONE]", "[NEEDS USER]", "[DISPATCH BLOCKED]"];
var LAST_MESSAGE_PAGE = 8;
var TERMINAL_TRAILING_PUNCT = ".。!！?？,，;；:：";
function terminalMarkOf(text) {
  const lines = text.split(/\r?\n/);
  let last = "";
  for (let index = lines.length - 1;index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (line !== "") {
      last = line;
      break;
    }
  }
  if (last === "")
    return;
  for (const mark of TERMINAL_MARKS) {
    if (!last.startsWith(mark))
      continue;
    const rest = last.slice(mark.length).trim();
    if (rest === "" || [...rest].every((char) => TERMINAL_TRAILING_PUNCT.includes(char)))
      return mark;
  }
  return;
}
async function lastAssistantReply(controller, sessionId, seq) {
  if (typeof controller.page !== "function") {
    return { error: "this harness has no sessionController.page, so its last assistant message cannot be read" };
  }
  const at = Number(seq);
  if (!Number.isFinite(at)) {
    return { error: "the harness gave no sequence number for it, so its last assistant message cannot be read" };
  }
  let page;
  try {
    page = await controller.page({ address: { kind: "session", sessionId }, throughSeq: at - 1, maxMessages: LAST_MESSAGE_PAGE }, AbortSignal.timeout(HISTORY_TIMEOUT_MS));
  } catch (error) {
    return { error: `its last assistant message could not be read (${reasonOf(error)})` };
  }
  if (page === undefined) {
    return { error: "the harness returned nothing for it, so its last assistant message cannot be read" };
  }
  const events = (page.records ?? []).map((record) => record?.event);
  for (let index = events.length - 1;index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type !== "assistant/message")
      continue;
    const message = event.data?.message;
    const text = blockText(message?.content);
    if (text === "")
      continue;
    const messageSeq = Number(event.seq);
    return { text, seq: Number.isFinite(messageSeq) ? messageSeq : Math.max(0, at - 1) };
  }
  return { error: "no assistant message with text was found among its last events" };
}
async function lastAssistantText(controller, sessionId, seq) {
  const reply = await lastAssistantReply(controller, sessionId, seq);
  return "error" in reply ? reply : { text: reply.text };
}
function deadlineSamples(records) {
  const minutes = [];
  for (const record of records) {
    const from = Number(record.dispatchedAt);
    const to = Number(record.notifiedAt);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from)
      continue;
    minutes.push((to - from) / 60000);
  }
  return minutes;
}
function suggestDeadlineSeconds(records, window = 30) {
  const sample = deadlineSamples(records).slice(-window);
  if (sample.length < 5)
    return;
  const sorted = [...sample].sort((a, b) => a - b);
  const pos = 0.95 * (sorted.length - 1);
  const lo = Math.floor(pos);
  const p95 = sorted[lo] + (pos - lo) * ((sorted[lo + 1] ?? sorted[lo]) - sorted[lo]);
  return Math.ceil(p95 * 1.2) * 60;
}
function dispatcherSessionOf(exec) {
  const id = exec?.agent?.session?.id;
  return typeof id === "string" && id !== "" ? id : undefined;
}
var MAX_RECEIPT_BODY_CHARS = 12000;
var ENDING_UNKNOWN = "unknown";
function clipEndingKind(kind) {
  const trimmed = kind.trim();
  if (trimmed === "")
    return ENDING_UNKNOWN;
  return trimmed.length <= 40 ? trimmed : trimmed.slice(0, 40);
}
function endingMarkOf(ending) {
  return `[DISPATCH ENDED: ${clipEndingKind(ending)}]`;
}
var ENDING_SENTENCES = {
  aborted: "the turn was aborted (the user or the host stopped it)",
  interrupted: "the host restarted while the turn was running, so it never finished",
  error: "the harness reported an error",
  blocked: "the turn parked waiting on an approval or an answer",
  "max-tokens": "the turn ran out of context (max-tokens)",
  [ENDING_UNKNOWN]: "the host reported no reason at all"
};
var ORPHAN_WATCH_MAX_CHECKS = 5;
function receiptText(record, sessionId, endTime, mark, turn, reason, conclusion, ending) {
  const title = typeof record?.title === "string" && record.title !== "" ? record.title : "(untitled)";
  const last = `turn ${turn === undefined ? "?" : turn}${reason === undefined ? "" : `, reason: ${reason}`}`;
  const head = `[Dispatch receipt · ${title}] ${mark} · session ${sessionId} · ended ${stamp(endTime)} (${last})`;
  if (ending !== undefined) {
    const kind = clipEndingKind(ending);
    const why = ENDING_SENTENCES[kind] ?? `the host ended the turn with reason "${kind}", which this plugin does not recognize (treated as an abnormal end)`;
    const partialLine = firstContentLine(conclusion);
    const partial = partialLine === "" || terminalMarkOf(partialLine) !== undefined ? "" : `last output (may be partial): ${clipConclusionLine(partialLine)}`;
    const nextSteps = kind === "blocked" ? "这条会话停在等审批或答问：批下来宿主可能自己接着跑，别急着重派；read_session_transcript 取全文。" : "结局已终：这条会话不会自己继续——要续跑用 session_message 续投这个会话，或重新派一次；read_session_transcript 取全文。";
    return [
      head,
      `This dispatch did not finish: ${why}. No terminal mark was written for it, so nothing here counts as done.`,
      partial,
      nextSteps
    ].filter((line) => line !== "").join(`
`);
  }
  const body = (conclusion ?? "").trim();
  if (body === "") {
    return `${head}
${mark}`;
  }
  if (body.length > MAX_RECEIPT_BODY_CHARS) {
    return `${head}
${body.slice(0, MAX_RECEIPT_BODY_CHARS)}
...(truncated, ${body.length} chars total; call read_session_transcript for full text)`;
  }
  return `${head}
${body}`;
}
function firstContentLine(conclusion) {
  for (const raw of (conclusion ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("```"))
      continue;
    const stripped = line.replace(/^[\s\u3000#>*+\-|]+/, "").trim();
    if (stripped !== "")
      return stripped;
  }
  return "";
}
function clipConclusionLine(line) {
  return line.length <= CONCLUSION_LINE_CLIP ? line : `${line.slice(0, CONCLUSION_LINE_CLIP - 1)}…`;
}
function createDispatchNotifier(deps = {}) {
  const ledgerPath = deps.ledger ?? defaultLedgerPath();
  const quietMs = deps.quietMs ?? QUIET_WINDOW_MS;
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(() => {
    fn();
  }, ms));
  const clearTimer = deps.clearTimer ?? ((handle2) => clearTimeout(handle2));
  const log = deps.log ?? ((line) => console.warn(`[dsbot-session-create] ${line}`));
  const outboxPath = deps.outboxPath ?? defaultOutboxPath(deps.env ?? process.env, deps.home ?? homedir2(), ledgerPath);
  const outboxOff = ((deps.env ?? process.env)[RECEIPT_OUTBOX_DISABLE_ENV] ?? "").trim() === "1";
  const backoff = deps.backoffMs ?? RECEIPT_BACKOFF_MS;
  const maxAttempts = deps.maxAttempts ?? RECEIPT_MAX_ATTEMPTS;
  const deadlineCheckMs = Math.max(1, deps.deadlineCheckMs ?? 60000);
  const botStateOpts = { botStatePath: deps.botStatePath, env: deps.env, home: deps.home };
  const progressConfigPath = deps.progressConfigPath ?? join3(dirname4(ledgerPath), PROGRESS_CONFIG_FILE);
  const progressStatePath = deps.progressStatePath ?? join3(dirname4(ledgerPath), PROGRESS_STATE_FILE);
  const progressLoad = loadProgressConfig(progressConfigPath, log);
  const progressOff = progressLoad.disabled;
  if (progressOff)
    log(`the progress scan is off: ${progressLoad.reason}`);
  const progressConfig = progressLoad.config;
  let nextScanAt = now();
  const pending = new Map;
  const notified = new Set;
  const endingSent = new Set;
  let retryHandle;
  let retryAt = Number.POSITIVE_INFINITY;
  const attemptLedger = new Map;
  let lane = Promise.resolve();
  function attemptsOf(entry) {
    return Math.max(entry.attempts, attemptLedger.get(entry.receiptId) ?? 0);
  }
  async function closeOutbox(sessionId, patch, options = {}) {
    try {
      await mutateOutbox(outboxPath, (entries) => closeEntry(entries, sessionId, patch, options), now());
    } catch (error) {
      log(`the receipt outbox could not be updated while closing the receipt for ${sessionId} (${reasonOf(error)}).`);
    }
  }
  async function closeReceiptOfTurn(sessionId, endTime, patch) {
    let only;
    try {
      const entries = await readOutbox(outboxPath);
      const mine = entries.filter((entry) => entry.sessionId === sessionId && kindOf(entry) === "receipt" && entry.status === "pending" && entry.endTime === endTime);
      only = mine.reduce((best, entry) => best === undefined || entry.createdAt > best.createdAt ? entry : best, undefined)?.receiptId;
    } catch {
      only = undefined;
    }
    await closeOutbox(sessionId, patch, only === undefined ? { only: receiptIdOf(sessionId, endTime) } : { only });
  }
  async function endingStillOwed(sessionId, endTime) {
    if (outboxOff)
      return "open";
    try {
      const entries = await readOutbox(outboxPath);
      const mine = entries.find((entry) => entry.receiptId === receiptIdOf(sessionId, endTime) && kindOf(entry) === "receipt");
      return mine !== undefined && mine.status === "pending" ? "open" : "closed";
    } catch {
      return "unreadable";
    }
  }
  function disarmRetry() {
    if (retryHandle !== undefined) {
      clearTimer(retryHandle);
      retryHandle = undefined;
    }
    retryAt = Number.POSITIVE_INFINITY;
  }
  function armRetry(delay) {
    if (!Number.isFinite(delay) || delay < 0)
      return;
    if (retryHandle !== undefined && retryAt <= delay)
      return;
    disarmRetry();
    retryAt = delay;
    retryHandle = setTimer(async () => {
      retryHandle = undefined;
      retryAt = Number.POSITIVE_INFINITY;
      await reconcile();
    }, Math.max(1, delay));
  }
  async function armFromOutbox(readEntries) {
    await progressTick();
    let entries;
    if (readEntries !== undefined) {
      entries = readEntries;
    } else {
      try {
        entries = await readOutbox(outboxPath);
      } catch (error) {
        log(`the receipt outbox could not be read, so no retry was scheduled (${reasonOf(error)}).`);
        return;
      }
    }
    const owed = pendingOf(entries);
    const deadlines = pendingDeadlines(entries);
    const progressDebt = progressOff ? false : await hasUnsettledDispatches(entries);
    if (owed.length === 0 && deadlines.length === 0 && !progressDebt) {
      disarmRetry();
      return;
    }
    let next = Number.POSITIVE_INFINITY;
    if (progressDebt)
      next = Math.min(next, Math.max(1, nextScanAt - now()));
    const receipts = owed.filter((entry) => kindOf(entry) === "receipt");
    if (receipts.length > 0) {
      const attempts = receipts.reduce((most, entry) => Math.max(most, attemptsOf(entry)), 0);
      next = Math.min(next, retryDelayOf(attempts, backoff));
    }
    if (deadlines.length > 0) {
      const soonestDue = deadlines.reduce((min, entry) => Math.min(min, entry.deadline?.dueAt ?? Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY);
      next = Math.min(next, Math.max(1, soonestDue - now()), deadlineCheckMs);
    }
    armRetry(next);
  }
  async function hasUnsettledDispatches(receipts) {
    try {
      const rows = await readLedger(ledgerPath);
      return hasUnsettled({ rows, receipts, state: readProgressState(progressStatePath, { log }) });
    } catch (error) {
      log(`the dispatch ledger could not be read, so the progress scan was not scheduled this round (${reasonOf(error)}).`);
      return false;
    }
  }
  async function progressTick() {
    if (progressOff)
      return;
    if (now() < nextScanAt)
      return;
    nextScanAt = now() + progressConfig.scanMinutes * 60000;
    try {
      await runProgressScan();
    } catch (error) {
      log(`the progress scan failed (${reasonOf(error)}).`);
    }
  }
  async function runProgressScan() {
    let rows;
    try {
      rows = await readLedger(ledgerPath);
    } catch (error) {
      log(`the progress scan skipped this round: the dispatch ledger could not be read (${reasonOf(error)}).`);
      return;
    }
    let receipts;
    try {
      receipts = await readOutbox(outboxPath);
    } catch (error) {
      log(`the progress scan skipped this round: the receipt outbox could not be read (${reasonOf(error)}).`);
      return;
    }
    const state = readProgressState(progressStatePath, { log });
    const controller = deps.controllerOf?.();
    const probes = {};
    for (const row of rows) {
      if (probes[row.sessionId] !== undefined)
        continue;
      if (typeof controller?.resolveAgent !== "function") {
        probes[row.sessionId] = { ok: false, reason: "this harness has no sessionController.resolveAgent" };
        continue;
      }
      const resolved = await resolveQuietly(controller, row.sessionId);
      if (resolved === undefined || resolved.error !== undefined || resolved.agent === undefined) {
        probes[row.sessionId] = { ok: false, reason: "the harness would not resolve this Session" };
        continue;
      }
      const status = typeof resolved.agent.status === "string" ? resolved.agent.status : undefined;
      const rawSeq = Number(resolved.agent.session?.seq);
      const seq = Number.isFinite(rawSeq) ? rawSeq : undefined;
      probes[row.sessionId] = { ok: true, ...status === undefined ? {} : { status }, ...seq === undefined ? {} : { seq } };
    }
    const dispatchers = {};
    const botState = await loadBotState(botStateOpts);
    for (const row of rows) {
      const key = batchKeyOf(row);
      if (key === "" || dispatchers[key] !== undefined)
        continue;
      const target = await resolveDispatcherTarget(row, { ...botStateOpts, botState });
      dispatchers[key] = target.sessionId;
    }
    const plan = planScan({ now: now(), config: progressConfig, state, rows, receipts, probes, dispatchers });
    let sent = 0;
    for (const send of plan.sends) {
      if (typeof controller?.prompt !== "function")
        break;
      try {
        await controller.prompt({ requestId: send.requestId, sessionId: send.to, mode: "queue", content: [{ type: "text", text: send.text }] }, AbortSignal.timeout(NOTIFY_TIMEOUT_MS));
        sent += 1;
      } catch (error) {
        log(`the progress ${send.kind} for ${send.to} did not go through (${reasonOf(error)}).`);
      }
    }
    writeProgressState(progressStatePath, plan.nextState, { log });
    log(`progress scan: ${plan.candidates} candidate(s), ${plan.settled} settled, ${plan.undecidable} undecidable, ${sent} message(s) sent.`);
  }
  async function lookupRecord(sessionId) {
    try {
      const record = (await readLedger(ledgerPath)).find((record2) => record2.sessionId === sessionId);
      return record === undefined ? { found: false, unreadable: false } : { found: true, record };
    } catch (error) {
      log(`the dispatch ledger could not be read, so no delivery decision was made for ${sessionId} (${reasonOf(error)}).`);
      return { found: false, unreadable: true };
    }
  }
  async function recordOf(sessionId) {
    const lookup = await lookupRecord(sessionId);
    return lookup.found ? lookup.record : undefined;
  }
  async function resolveQuietly(controller, sessionId) {
    try {
      return await controller.resolveAgent?.(sessionId);
    } catch (error) {
      log(`the harness would not resolve the Session ${sessionId} (${reasonOf(error)}).`);
      return;
    }
  }
  async function firstBusyChild(sessionId, controller) {
    let children;
    try {
      children = (await readLedger(ledgerPath)).filter((record) => record.dispatcherSessionId === sessionId && record.sessionId !== sessionId);
    } catch (error) {
      log(`the dispatch ledger could not be read while checking whether ${sessionId} is still waiting on its own dispatches (${reasonOf(error)}).`);
      return;
    }
    for (const child of children) {
      const resolved = await resolveQuietly(controller, child.sessionId);
      if (resolved?.agent === undefined)
        continue;
      if (resolved.agent.status !== "idle")
        return child.sessionId;
    }
    return;
  }
  async function deliver(sessionId, endTime, turn, reason, ending, endingWritten = true) {
    const endingKind = ending === undefined ? undefined : clipEndingKind(ending);
    const isEnding = endingKind !== undefined;
    const receiptId = receiptIdOf(sessionId, endTime);
    const receiptReason = isEnding ? reason ?? endingKind : reason;
    if (isEnding) {
      if (endingSent.has(receiptId))
        return "closed";
      if (endingWritten) {
        const owed = await endingStillOwed(sessionId, endTime);
        if (owed === "closed")
          return "closed";
        if (owed === "unreadable") {
          log(`${sessionId} ended, but the receipt outbox could not be read; the end-of-turn receipt stays pending.`);
          return "pending";
        }
      }
    }
    if (!isEnding && notified.has(sessionId))
      return "closed";
    const record = await recordOf(sessionId);
    if (record === undefined)
      return "pending";
    if (!isEnding && typeof record.notifiedAt === "number" && record.notifiedAt >= endTime) {
      await closeReceiptOfTurn(sessionId, endTime, { status: "delivered", closedAt: now(), deliveredAt: record.notifiedAt });
      return "closed";
    }
    const dispatching = await resolveDispatcherTarget(record, botStateOpts);
    let dispatcher = dispatching.sessionId;
    let authoritative = dispatching.authoritative;
    let botId = dispatching.botId;
    if (dispatcher === "") {
      log(`${sessionId} went quiet, but its ledger line has no dispatcherSessionId (it was dispatched before this feature), so no receipt was sent.`);
      await closeReceiptOfTurn(sessionId, endTime, { status: "abandoned", abandonedReason: "dispatcher-gone", closedAt: now() });
      return "closed";
    }
    if (dispatcher === sessionId) {
      dispatcher = typeof record.dispatcherSessionId === "string" ? record.dispatcherSessionId : "";
      authoritative = false;
      if (dispatcher === "" || dispatcher === sessionId) {
        await closeReceiptOfTurn(sessionId, endTime, { status: "abandoned", abandonedReason: "dispatcher-gone", closedAt: now() });
        return "closed";
      }
    }
    const controller = deps.controllerOf?.();
    if (typeof controller?.resolveAgent !== "function" || typeof controller?.prompt !== "function") {
      log(`${sessionId} went quiet, but this harness has no sessionController.resolveAgent/prompt, so no receipt was sent.`);
      return "pending";
    }
    const resolved = await resolveQuietly(controller, sessionId);
    if (!isEnding) {
      if (resolved?.agent?.status !== "idle") {
        log(`${sessionId} went quiet, but the harness does not report it idle (status=${shortOf(resolved?.agent?.status)}), so no receipt was sent.`);
        return "pending";
      }
      const waitingOn = await firstBusyChild(sessionId, controller);
      if (waitingOn !== undefined) {
        log(`${sessionId} went quiet, but the Session it dispatched (${waitingOn}) is not idle, so it is waiting rather than finished; no receipt was sent.`);
        return "pending";
      }
    }
    const lastText = await lastAssistantText(controller, sessionId, resolved?.agent?.session?.seq);
    let mark;
    let conclusion;
    if (isEnding) {
      mark = endingMarkOf(endingKind);
      conclusion = "error" in lastText ? undefined : lastText.text;
    } else {
      if ("error" in lastText) {
        log(`${sessionId} went quiet, but ${lastText.error}; no receipt was sent.`);
        return "pending";
      }
      const found = terminalMarkOf(lastText.text);
      if (found === undefined) {
        log(`${sessionId} went quiet, but its last message has no terminal mark; receipt withheld (expected one of ${TERMINAL_MARKS.join(" / ")}).`);
        await closeReceiptOfTurn(sessionId, endTime, { status: "abandoned", abandonedReason: "superseded", closedAt: now() });
        return "closed";
      }
      mark = found;
      conclusion = lastText.text;
    }
    if (!isEnding) {
      const targetSeq = Number(resolved?.agent?.session?.seq);
      const targetHeadSeq = Number.isFinite(targetSeq) ? Math.max(0, targetSeq - 1) : undefined;
      if (typeof record.lastReadSeq === "number" && targetHeadSeq !== undefined && record.lastReadSeq >= targetHeadSeq) {
        notified.add(sessionId);
        try {
          await markNotified(ledgerPath, sessionId, now());
        } catch (error) {
          log(`the receipt for ${sessionId} was suppressed (already read), but the ledger could not record notifiedAt (${reasonOf(error)}).`);
        }
        log(`${sessionId} completed, but its transcript was already read (lastReadSeq=${record.lastReadSeq} >= headSeq=${targetHeadSeq}); receipt suppressed.`);
        await closeReceiptOfTurn(sessionId, endTime, { status: "delivered", closedAt: now(), deliveredAt: now() });
        return "closed";
      }
    }
    let target = await resolveQuietly(controller, dispatcher);
    if ((target === undefined || target.error !== undefined || target.agent === undefined) && record.returnTo) {
      try {
        const reResolved = await resolveReturnTo(record.returnTo, { botStatePath: deps.botStatePath, env: deps.env, home: deps.home });
        if (reResolved.sessionId && reResolved.sessionId !== dispatcher) {
          dispatcher = reResolved.sessionId;
          authoritative = true;
          if (reResolved.botId !== undefined)
            botId = reResolved.botId;
          target = await resolveQuietly(controller, dispatcher);
        }
      } catch {}
    }
    if (target === undefined || target.error !== undefined || target.agent === undefined) {
      log(`${sessionId} went quiet, but the dispatching Session ${dispatcher} is gone, so there is nowhere to send the receipt.`);
      await closeReceiptOfTurn(sessionId, endTime, { status: "abandoned", abandonedReason: "dispatcher-gone", closedAt: now() });
      return "closed";
    }
    if (!authoritative && dispatching.botKnown) {
      let ghostId;
      let alreadyDelivered = false;
      try {
        const entries = await readOutbox(outboxPath);
        const mine = entries.filter((entry) => entry.sessionId === sessionId && kindOf(entry) === "receipt" && entry.status === "pending");
        const newest = mine.reduce((best, entry) => best === undefined || entry.endTime > best.endTime || entry.endTime === best.endTime && entry.createdAt > best.createdAt ? entry : best, undefined);
        if (newest !== undefined) {
          ghostId = newest.receiptId;
          alreadyDelivered = newest.deliveredTo === dispatcher && typeof newest.ghostDeliveredAt === "number";
        }
      } catch (error) {
        log(`the receipt outbox could not be read before deciding whether to re-send the receipt for ${sessionId} (${reasonOf(error)}).`);
      }
      if (alreadyDelivered)
        return "pending";
      try {
        await controller.prompt({
          requestId: receiptIdOf(sessionId, endTime),
          sessionId: dispatcher,
          mode: "queue",
          content: [{ type: "text", text: receiptText(record, sessionId, endTime, mark, turn, receiptReason, conclusion, endingKind) }]
        }, AbortSignal.timeout(NOTIFY_TIMEOUT_MS));
      } catch (error) {
        log(`the receipt for ${sessionId} did not go through (${reasonOf(error)}); the next turn to end will try again.`);
        return "pending";
      }
      log(`the receipt for ${sessionId} went to ${dispatcher}, which is not ${botLabelOf(botId, dispatching.botName)}'s current Session; the debt stays pending (delivered-to-ghost).`);
      if (ghostId !== undefined) {
        try {
          await mutateOutbox(outboxPath, (entries) => entries.map((entry) => entry.receiptId === ghostId && entry.status === "pending" ? {
            ...entry,
            deliveredTo: dispatcher,
            ghostDeliveredAt: now(),
            ...botId === undefined ? {} : { dispatcherBotId: botId }
          } : entry), now());
        } catch (error) {
          log(`the receipt outbox could not record the ghost delivery for ${sessionId} (${reasonOf(error)}).`);
        }
      }
      return "pending";
    }
    try {
      await controller.prompt({
        requestId: receiptIdOf(sessionId, endTime),
        sessionId: dispatcher,
        mode: "queue",
        content: [{ type: "text", text: receiptText(record, sessionId, endTime, mark, turn, receiptReason, conclusion, endingKind) }]
      }, AbortSignal.timeout(NOTIFY_TIMEOUT_MS));
    } catch (error) {
      log(`the receipt for ${sessionId} did not go through (${reasonOf(error)}); the next turn to end will try again.`);
      return "pending";
    }
    if (!isEnding) {
      notified.add(sessionId);
      try {
        await markNotified(ledgerPath, sessionId, now());
      } catch (error) {
        log(`the receipt for ${sessionId} was delivered, but the ledger could not record notifiedAt (${reasonOf(error)}).`);
      }
    }
    if (dispatcher !== record.dispatcherSessionId) {
      log(`the receipt for ${sessionId} was re-addressed from ${record.dispatcherSessionId} to ${dispatcher} (Bot ${botLabelOf(botId, dispatching.botName)} rotated its Session).`);
    }
    log(`receipt for ${sessionId} delivered to the dispatching Session ${dispatcher}.`);
    await closeReceiptOfTurn(sessionId, endTime, {
      status: "delivered",
      closedAt: now(),
      deliveredAt: endTime,
      deliveredTo: dispatcher,
      ...botId === undefined ? {} : { dispatcherBotId: botId }
    });
    if (isEnding)
      endingSent.add(receiptId);
    return "delivered";
  }
  async function closeWatch(sessionId, patch = { status: "delivered", closedAt: now() }) {
    try {
      await mutateOutbox(outboxPath, (entries) => closeDeadline(entries, sessionId, patch), now());
    } catch (error) {
      log(`the deadline watch for ${sessionId} could not be closed on the receipt outbox (${reasonOf(error)}).`);
    }
  }
  async function settleOrphanWatch(entry, cause = "record-missing") {
    const attempts = attemptsOf(entry);
    if (attempts + 1 >= ORPHAN_WATCH_MAX_CHECKS) {
      log(cause === "session-gone" ? `the deadline watch for ${entry.sessionId} still cannot resolve its Session after ${attempts + 1} checks; closing it (record-gone).` : `the deadline watch for ${entry.sessionId} has no line on the dispatch ledger after ${attempts + 1} checks; closing it (record-gone).`);
      await closeWatch(entry.sessionId, { status: "abandoned", closedAt: now(), abandonedReason: "record-gone" });
      return "closed";
    }
    attemptLedger.set(entry.receiptId, attempts + 1);
    try {
      await mutateOutbox(outboxPath, (entries) => entries.map((item) => item.receiptId === entry.receiptId && item.status === "pending" ? { ...item, attempts: Math.max(item.attempts, attempts + 1), lastAttemptAt: now() } : item), now());
      attemptLedger.delete(entry.receiptId);
    } catch (writeError) {
      log(`the receipt outbox could not record the orphan check for ${entry.sessionId} (${reasonOf(writeError)}); the attempt count is kept in memory.`);
    }
    return "pending";
  }
  async function checkDeadline(entry) {
    const sessionId = entry.sessionId;
    const lookup = await lookupRecord(sessionId);
    if (!lookup.found) {
      if (lookup.unreadable)
        return "pending";
      return settleOrphanWatch(entry);
    }
    const record = lookup.record;
    if (typeof record.notifiedAt === "number") {
      await closeWatch(sessionId, { status: "delivered", closedAt: now() });
      return "closed";
    }
    try {
      const entries = await readOutbox(outboxPath);
      const receiptClosed = entries.some((entry2) => entry2.sessionId === sessionId && kindOf(entry2) === "receipt" && entry2.status !== "pending");
      if (receiptClosed) {
        await closeWatch(sessionId, { status: "delivered", closedAt: now() });
        return "closed";
      }
    } catch (error) {
      log(`the receipt outbox could not be read while checking the deadline watch for ${sessionId} (${reasonOf(error)}).`);
      return "pending";
    }
    const dueAt = entry.deadline?.dueAt ?? Number.POSITIVE_INFINITY;
    if (now() < dueAt)
      return "pending";
    const controller = deps.controllerOf?.();
    if (typeof controller?.resolveAgent !== "function" || typeof controller?.prompt !== "function")
      return "pending";
    const resolved = await resolveQuietly(controller, sessionId);
    if (resolved === undefined || resolved.error !== undefined || resolved.agent === undefined) {
      return settleOrphanWatch(entry, "session-gone");
    }
    if (resolved.agent.status !== "idle")
      return "pending";
    const waitingOn = await firstBusyChild(sessionId, controller);
    if (waitingOn !== undefined)
      return "pending";
    const dispatching = await resolveDispatcherTarget(record, botStateOpts);
    let dispatcher = dispatching.sessionId;
    let authoritative = dispatching.authoritative;
    let botId = dispatching.botId;
    if ((dispatcher === "" || !authoritative) && record.returnTo) {
      try {
        const reResolved = await resolveReturnTo(record.returnTo, { botStatePath: deps.botStatePath, env: deps.env, home: deps.home });
        if (reResolved.sessionId !== "") {
          dispatcher = reResolved.sessionId;
          authoritative = true;
          if (reResolved.botId !== undefined)
            botId = reResolved.botId;
        }
      } catch {}
    }
    if (dispatcher === "" || dispatcher === sessionId) {
      await closeWatch(sessionId, { status: "abandoned", closedAt: now(), abandonedReason: "dispatcher-gone" });
      return "closed";
    }
    if (!authoritative && dispatching.botKnown) {
      const attempts = attemptsOf(entry);
      if (attempts >= maxAttempts) {
        log(`the deadline escalation for ${sessionId} kept having no authoritative target; giving up (dispatcher-gone).`);
        await closeWatch(sessionId, { status: "abandoned", closedAt: now(), abandonedReason: "dispatcher-gone" });
        return "closed";
      }
      log(`the deadline escalation for ${sessionId} cannot be addressed: ${botLabelOf(botId, dispatching.botName)}'s current Session is unknown; the watch stays pending (${attempts + 1}/${maxAttempts}).`);
      attemptLedger.set(entry.receiptId, attempts + 1);
      try {
        await mutateOutbox(outboxPath, (entries) => entries.map((item) => item.receiptId === entry.receiptId && item.status === "pending" ? { ...item, attempts: Math.max(item.attempts, attempts + 1), lastAttemptAt: now() } : item), now());
        attemptLedger.delete(entry.receiptId);
      } catch (writeError) {
        log(`the receipt outbox could not record the deadline check for ${sessionId} (${reasonOf(writeError)}); the attempt count is kept in memory.`);
      }
      return "pending";
    }
    let target = await resolveQuietly(controller, dispatcher);
    if (target === undefined || target.error !== undefined || target.agent === undefined) {
      await closeWatch(sessionId, { status: "abandoned", closedAt: now(), abandonedReason: "dispatcher-gone" });
      return "closed";
    }
    const overdueMinutes = Math.max(0, Math.round((now() - dueAt) / 60000));
    const text = `[Dispatch deadline · ${typeof record.title === "string" && record.title !== "" ? record.title : "(untitled)"}] session ${sessionId} · due ${stamp(dueAt)} (${overdueMinutes} min overdue)
No terminal receipt yet. 超时请人介入：read_session_transcript 看它卡在哪，或手动收口。`;
    try {
      await controller.prompt({ requestId: randomUUID(), sessionId: dispatcher, mode: "queue", content: [{ type: "text", text }] }, AbortSignal.timeout(NOTIFY_TIMEOUT_MS));
    } catch (error) {
      log(`the deadline escalation for ${sessionId} did not go through (${reasonOf(error)}); it will retry with backoff.`);
      const attempts = attemptsOf(entry);
      if (attempts >= maxAttempts) {
        log(`the deadline escalation for ${sessionId} was retried ${attempts} times without going through; giving up (max-attempts).`);
        await closeWatch(sessionId, { status: "abandoned", closedAt: now(), abandonedReason: "max-attempts" });
        return "closed";
      }
      attemptLedger.set(entry.receiptId, attempts + 1);
      try {
        await mutateOutbox(outboxPath, (entries) => entries.map((item) => item.receiptId === entry.receiptId && item.status === "pending" ? { ...item, attempts: Math.max(item.attempts, attempts + 1), lastAttemptAt: now() } : item), now());
        attemptLedger.delete(entry.receiptId);
      } catch (writeError) {
        log(`the receipt outbox could not record the deadline retry for ${sessionId} (${reasonOf(writeError)}); the attempt count is kept in memory.`);
      }
      return "pending";
    }
    log(`deadline escalation for ${sessionId} delivered to the dispatching Session ${dispatcher}.`);
    try {
      await mutateOutbox(outboxPath, (entries) => entries.map((item) => item.receiptId === entry.receiptId && item.status === "pending" ? { ...item, status: "delivered", closedAt: now(), deliveredTo: dispatcher, deadline: { ...item.deadline ?? { dueAt, intervalMs: deadlineCheckMs }, escalated: true } } : item), now());
    } catch (error) {
      log(`the deadline watch for ${sessionId} could not be marked escalated on the receipt outbox (${reasonOf(error)}).`);
    }
    return "escalated";
  }
  async function writeClosedReceipt(sessionId, dispatcher, returnTo, terminalKey, endTime, abandonedReason, turn, reason) {
    const entry = {
      receiptId: receiptIdOf(sessionId, terminalKey),
      sessionId,
      headSeq: terminalKey,
      dispatcherSessionId: dispatcher,
      ...returnTo === undefined ? {} : { returnTo },
      mark: "",
      ...turn === undefined ? {} : { turn },
      ...reason === undefined ? {} : { reason },
      endTime,
      status: "abandoned",
      attempts: 0,
      createdAt: endTime,
      closedAt: endTime,
      abandonedReason
    };
    try {
      await mutateOutbox(outboxPath, (entries) => {
        const kept = closeEntry(entries, sessionId, { status: "abandoned", abandonedReason: "superseded", closedAt: endTime }, { keep: entry.receiptId });
        return enqueueEntry(kept, entry);
      }, now());
    } catch (error) {
      log(`the closed receipt for ${sessionId} could not be written to the receipt outbox (${reasonOf(error)}).`);
    }
  }
  async function capture(sessionId, turn, reason, endTime) {
    if (outboxOff)
      return;
    const record = await recordOf(sessionId);
    if (record === undefined)
      return;
    const dispatcher = record.dispatcherSessionId;
    if (dispatcher === undefined || dispatcher === "" || dispatcher === sessionId)
      return;
    const controller = deps.controllerOf?.();
    if (typeof controller?.resolveAgent !== "function" || typeof controller.page !== "function") {
      log(`${sessionId} finished, but this host cannot read a session's reply; the receipt is written as abandoned (unreadable).`);
      await writeClosedReceipt(sessionId, dispatcher, record.returnTo, endTime, endTime, "unreadable", turn, reason);
      return;
    }
    const resolved = await resolveQuietly(controller, sessionId);
    const reply = await lastAssistantReply(controller, sessionId, resolved?.agent?.session?.seq);
    if ("error" in reply) {
      log(`${sessionId} finished, but ${reply.error}; the receipt is written as abandoned (unreadable).`);
      await writeClosedReceipt(sessionId, dispatcher, record.returnTo, endTime, endTime, "unreadable", turn, reason);
      return;
    }
    const mark = terminalMarkOf(reply.text);
    if (mark === undefined) {
      log(`${sessionId} finished, but its last message has no terminal mark; the receipt is written as abandoned (no-mark), expected one of ${TERMINAL_MARKS.join(" / ")}.`);
      await writeClosedReceipt(sessionId, dispatcher, record.returnTo, reply.seq, endTime, "no-mark", turn, reason);
      return;
    }
    const entry = {
      receiptId: receiptIdOf(sessionId, reply.seq),
      sessionId,
      headSeq: reply.seq,
      dispatcherSessionId: dispatcher,
      ...record.dispatcherBotId === undefined ? {} : { dispatcherBotId: record.dispatcherBotId },
      ...record.returnTo === undefined ? {} : { returnTo: record.returnTo },
      mark,
      ...turn === undefined ? {} : { turn },
      ...reason === undefined ? {} : { reason },
      endTime,
      status: "pending",
      attempts: 0,
      createdAt: endTime
    };
    try {
      await mutateOutbox(outboxPath, (entries) => {
        const kept = closeEntry(entries, sessionId, { status: "abandoned", abandonedReason: "superseded", closedAt: endTime }, { keep: entry.receiptId });
        return enqueueEntry(kept, entry);
      }, now());
    } catch (error) {
      log(`the receipt for ${sessionId} could not be written to the receipt outbox (${reasonOf(error)}); it will only be delivered while this host keeps running.`);
    }
  }
  async function captureEnding(sessionId, turn, reason, endTime) {
    if (outboxOff)
      return false;
    const record = await recordOf(sessionId);
    if (record === undefined) {
      log(`${sessionId} ended abnormally, but this plugin keeps no dispatch record for it; no end-of-turn receipt.`);
      return false;
    }
    const dispatcher = record.dispatcherSessionId;
    if (dispatcher === undefined || dispatcher === "" || dispatcher === sessionId) {
      log(`${sessionId} ended abnormally, but its ledger line has no dispatcher; no end-of-turn receipt.`);
      return false;
    }
    const ending = clipEndingKind(typeof reason === "string" ? reason : "");
    const entry = {
      receiptId: receiptIdOf(sessionId, endTime),
      sessionId,
      headSeq: endTime,
      dispatcherSessionId: dispatcher,
      ...record.dispatcherBotId === undefined ? {} : { dispatcherBotId: record.dispatcherBotId },
      ...record.returnTo === undefined ? {} : { returnTo: record.returnTo },
      mark: "",
      ...turn === undefined ? {} : { turn },
      ...reason === undefined ? {} : { reason },
      ending,
      endTime,
      status: "pending",
      attempts: 0,
      createdAt: endTime
    };
    try {
      await mutateOutbox(outboxPath, (entries) => {
        const kept = closeEntry(entries, sessionId, { status: "abandoned", abandonedReason: "superseded", closedAt: endTime }, { keep: entry.receiptId });
        return enqueueEntry(kept, entry);
      }, now());
      return true;
    } catch (error) {
      log(`the end-of-turn receipt for ${sessionId} could not be written to the receipt outbox (${reasonOf(error)}); it will only be delivered while this host keeps running.`);
      return false;
    }
  }
  async function reconcileOnce() {
    const report = { pending: 0, delivered: 0, closed: 0, abandoned: 0 };
    let entries;
    let owed;
    try {
      entries = await readOutbox(outboxPath);
      owed = pendingOf(entries);
    } catch (error) {
      log(`the receipt outbox could not be read, so no deferred receipt was retried (${reasonOf(error)}).`);
      return report;
    }
    if (owed.length === 0) {
      attemptLedger.clear();
      await armFromOutbox(entries);
      return report;
    }
    const owing = new Set(owed.map((entry) => entry.receiptId));
    for (const receiptId of [...attemptLedger.keys()]) {
      if (!owing.has(receiptId))
        attemptLedger.delete(receiptId);
    }
    const receipts = owed.filter((entry) => kindOf(entry) === "receipt");
    const newest = new Map;
    for (const entry of receipts) {
      const current = newest.get(entry.sessionId);
      if (current === undefined || entry.endTime > current.endTime || entry.endTime === current.endTime && entry.createdAt > current.createdAt) {
        newest.set(entry.sessionId, entry);
      }
    }
    for (const [sessionId, entry] of newest) {
      try {
        await mutateOutbox(outboxPath, (entries2) => entries2.map((item) => item.sessionId === sessionId && item.status === "pending" && kindOf(item) === "receipt" && item.receiptId !== entry.receiptId ? { ...item, status: "abandoned", abandonedReason: "superseded", closedAt: now() } : item), now());
      } catch (error) {
        log(`the receipt outbox could not be pruned while retrying the receipt for ${sessionId} (${reasonOf(error)}).`);
      }
      const attempts = attemptsOf(entry);
      if (attempts >= maxAttempts) {
        log(`the receipt for ${sessionId} was retried ${attempts} times without going through; giving up (max-attempts).`);
        await closeOutbox(sessionId, { status: "abandoned", abandonedReason: "max-attempts", closedAt: now() }, { only: entry.receiptId });
        report.abandoned += 1;
        continue;
      }
      const outcome = await deliver(sessionId, entry.endTime, entry.turn, entry.reason, entry.ending);
      if (outcome === "delivered")
        report.delivered += 1;
      else if (outcome === "closed")
        report.closed += 1;
      else {
        report.pending += 1;
        const attemptAt = now();
        const next = attemptsOf(entry) + 1;
        attemptLedger.set(entry.receiptId, next);
        try {
          await mutateOutbox(outboxPath, (entries2) => entries2.map((item) => item.receiptId === entry.receiptId && item.status === "pending" ? { ...item, attempts: Math.max(item.attempts, next), lastAttemptAt: attemptAt } : item), attemptAt);
          attemptLedger.delete(entry.receiptId);
        } catch (error) {
          log(`the receipt outbox could not record retry ${next} for ${sessionId} (${reasonOf(error)}); the attempt count is kept in memory.`);
        }
      }
    }
    for (const entry of pendingDeadlines(owed)) {
      try {
        const outcome = await checkDeadline(entry);
        if (outcome === "escalated")
          report.delivered += 1;
        else if (outcome === "closed")
          report.closed += 1;
        else
          report.pending += 1;
      } catch (error) {
        log(`the deadline watch for ${entry.sessionId} could not be checked (${reasonOf(error)}).`);
        report.pending += 1;
      }
    }
    await armFromOutbox();
    return report;
  }
  function serialize(task) {
    const next = lane.then(task, task);
    lane = next.then(() => {
      return;
    }, () => {
      return;
    });
    return next;
  }
  function reconcile() {
    return serialize(reconcileOnce);
  }
  async function handle(session, event) {
    const sessionId = typeof session?.id === "string" ? session.id : undefined;
    if (sessionId === undefined || sessionId === "")
      return;
    const type = event?.type;
    if (type !== "turn/start" && type !== "turn/end")
      return;
    const record = await recordOf(sessionId);
    if (record === undefined)
      return;
    if (type === "turn/start") {
      const previous2 = pending.get(sessionId);
      if (previous2 !== undefined) {
        clearTimer(previous2.handle);
        pending.delete(sessionId);
      }
      notified.delete(sessionId);
      return;
    }
    const reason = typeof event?.data?.reason?.kind === "string" ? event.data.reason.kind : undefined;
    const turn = typeof event?.data?.turn === "number" ? event.data.turn : undefined;
    if (reason !== COMPLETED_REASON) {
      const previous2 = pending.get(sessionId);
      if (previous2 !== undefined)
        clearTimer(previous2.handle);
      pending.delete(sessionId);
      notified.delete(sessionId);
      const endTime2 = now();
      const ending = clipEndingKind(reason ?? "");
      log(`${sessionId} ended turn ${turn === undefined ? "?" : turn} with reason ${shortOf(reason)}; it is an abnormal end (${ending}), handled as an end-of-turn receipt.`);
      const written = await captureEnding(sessionId, turn, reason, endTime2);
      await serialize(async () => {
        const outcome = await deliver(sessionId, endTime2, turn, reason, ending, written);
        if (outcome === "pending")
          await armFromOutbox();
      });
      return;
    }
    const previous = pending.get(sessionId);
    if (previous !== undefined)
      clearTimer(previous.handle);
    const endTime = now();
    const handle2 = setTimer(() => {
      pending.delete(sessionId);
      return serialize(async () => {
        const outcome = await deliver(sessionId, endTime, turn, reason);
        if (outcome === "pending")
          await armFromOutbox();
      });
    }, quietMs);
    pending.set(sessionId, { endTime, handle: handle2 });
    capture(sessionId, turn, reason, endTime);
  }
  return {
    async onEvent(session, event) {
      try {
        await handle(session, event);
      } catch (error) {
        log(`a session event could not be handled (${reasonOf(error)}).`);
      }
    },
    reconcile,
    stop() {
      for (const quiet of pending.values())
        clearTimer(quiet.handle);
      pending.clear();
      disarmRetry();
    },
    pending: () => [...pending.entries()].map(([sessionId, quiet]) => ({ sessionId, endTime: quiet.endTime }))
  };
}
function installDispatchNotify(ctx, opts = {}) {
  const on = ctx?.on;
  if (typeof on !== "function") {
    console.warn("[dsbot-session-create] this harness context has no `on`, so a Session that finishes cannot report back by itself; read_session_transcript still works.");
    return;
  }
  const notifier = createDispatchNotifier({ ...opts, controllerOf: () => resolveServices(ctx).sessionController });
  on.call(ctx, "session/event", (session, event) => {
    notifier.onEvent(session, event);
  });
  notifier.reconcile();
  return notifier;
}

// src/autoresume.ts
var AUTORESUME_ENV_FLAG = "DSH_AUTORESUME_DISABLE";
var AUTORESUME_STATE_DIR_ENV = "DSH_AUTORESUME_STATE_DIR";
var AUTORESUME_PENDING_NAME = "restart-pending.json";
var AUTORESUME_ACK_NAME = "restart-pending.ack.json";
function resolveAutoresumeStateDir(env = process.env, home = homedir3()) {
  const explicit = (env[AUTORESUME_STATE_DIR_ENV] ?? "").trim();
  return explicit !== "" ? explicit : sessionCreateDir(env, home);
}
var AUTORESUME_STATE_DIR = resolveAutoresumeStateDir();
var AUTORESUME_PENDING_FILE = join4(AUTORESUME_STATE_DIR, AUTORESUME_PENDING_NAME);
var AUTORESUME_ACK_FILE = join4(AUTORESUME_STATE_DIR, AUTORESUME_ACK_NAME);
var AUTORESUME_RETRY_DELAYS_MS = [6000, 12000, 20000];
var AUTORESUME_DELAY_MS = AUTORESUME_RETRY_DELAYS_MS[0];
var AUTORESUME_TIMEOUT_MS = 1e4;
function reasonOf2(error) {
  return error instanceof Error ? error.message : String(error);
}
async function writeAtomicDefault(path, text) {
  const dir = dirname5(path);
  await mkdir3(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile3(tmp, text, "utf8");
  await rename3(tmp, path);
}
function isStrictlyNewer(candidate, acked) {
  const fresh = Date.parse(candidate);
  const old = Date.parse(acked);
  if (!Number.isNaN(fresh) && !Number.isNaN(old))
    return fresh > old;
  return candidate > acked;
}
function wakeupText(pointer, pendingFile) {
  const raw = pointer?.host_pid;
  const pid = typeof raw === "number" || typeof raw === "string" ? String(raw) : "未知";
  return `[重启自检] 宿主已重启（上一个宿主 pid ${pid}）。盘上有接手指针：${pendingFile} —— 先读它再动手，不要凭记忆。`;
}
async function recordFailure(input) {
  const record = {
    result: "send-failed",
    attempts: input.attempts,
    reason: input.reason,
    attempted_at: new Date(input.now()).toISOString()
  };
  if (input.sessionId !== undefined && input.sessionId !== "")
    record.session_id = input.sessionId;
  try {
    await input.writeAtomic(input.ackFile, `${JSON.stringify(record, null, 2)}
`);
    return;
  } catch (error) {
    const ackError = reasonOf2(error);
    input.log(`startup self-check: the failure record could not be written to ${input.ackFile} (${ackError}); the next start will still try again.`);
    return ackError;
  }
}
async function readAckedWrittenAt(ackFile, readText, log) {
  let text;
  try {
    text = await readText(ackFile);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      log(`startup self-check: ${ackFile} could not be read (${reasonOf2(error)}), so this pointer is treated as not yet confirmed.`);
    }
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    log(`startup self-check: ${ackFile} is not valid JSON (${reasonOf2(error)}), so this pointer is treated as not yet confirmed.`);
    return;
  }
  const writtenAt = parsed?.written_at;
  if (typeof writtenAt !== "string" || writtenAt === "") {
    log(`startup self-check: ${ackFile} has no written_at (a failure record, or an old format), so this pointer is treated as not yet confirmed.`);
    return;
  }
  return writtenAt;
}
async function runAutoResume(deps = {}) {
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line) => console.warn(`[dsbot-session-create] ${line}`));
  const attempts = Number.isFinite(deps.attempt) && deps.attempt >= 1 ? Math.trunc(deps.attempt) : 1;
  if (env[AUTORESUME_ENV_FLAG] === "1") {
    const reason = `${AUTORESUME_ENV_FLAG}=1`;
    log(`startup self-check skipped (${reason}); no pointer was read.`);
    return { status: "disabled", reason };
  }
  const stateDir = resolveAutoresumeStateDir(env);
  const pendingFile = deps.pendingFile ?? join4(stateDir, AUTORESUME_PENDING_NAME);
  const ackFile = deps.ackFile ?? join4(stateDir, AUTORESUME_ACK_NAME);
  const readText = deps.readText ?? ((path) => readFile3(path, "utf8"));
  const writeAtomic = deps.writeAtomic ?? writeAtomicDefault;
  const now = deps.now ?? (() => Date.now());
  let pointer;
  try {
    const text2 = await readText(pendingFile);
    const parsed = JSON.parse(text2);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      const reason = `${pendingFile} is not a JSON object`;
      log(`startup self-check: ${reason}; nothing was sent.`);
      return { status: "no-pointer", reason };
    }
    pointer = parsed;
  } catch (error) {
    const reason = reasonOf2(error);
    log(`startup self-check: no usable pointer at ${pendingFile} (${reason}); nothing was sent.`);
    return { status: "no-pointer", reason };
  }
  const writtenAt = pointer.written_at;
  if (typeof writtenAt !== "string" || writtenAt === "") {
    const reason = `${pendingFile} has no written_at`;
    log(`startup self-check: ${reason}, so it cannot be compared with the ack; nothing was sent.`);
    return { status: "written-at-missing", reason };
  }
  const acked = await readAckedWrittenAt(ackFile, readText, log);
  if (acked !== undefined && !isStrictlyNewer(writtenAt, acked)) {
    log(`startup self-check: the pointer written at ${writtenAt} was already confirmed (ack ${acked}); nothing was sent.`);
    return { status: "already-acked", writtenAt };
  }
  const notify = pointer.notify_session_id;
  const sessionId = typeof notify === "string" ? notify.trim() : "";
  if (sessionId === "") {
    const reason = `${pendingFile} has no usable notify_session_id (found ${typeof notify})`;
    log(`startup self-check: ${reason}; nothing was sent.`);
    return { status: "no-target", reason };
  }
  const fail = async (reason) => {
    log(`startup self-check: attempt ${attempts} did not wake Session "${sessionId}" (${reason}); the pointer stays unconfirmed.`);
    const ackError2 = await recordFailure({ ackFile, writeAtomic, log, reason, attempts, sessionId, now });
    return { status: "send-failed", writtenAt, sessionId, reason, attempts, ...ackError2 === undefined ? {} : { ackError: ackError2 } };
  };
  const controller = deps.controllerOf?.();
  const text = wakeupText(pointer, pendingFile);
  if (typeof controller?.prompt !== "function") {
    return await fail("this harness has no sessionController.prompt");
  }
  try {
    const outcome = await controller.prompt({
      requestId: randomUUID2(),
      sessionId,
      mode: "queue",
      content: [{ type: "text", text }]
    }, deps.signal ?? AbortSignal.timeout(AUTORESUME_TIMEOUT_MS));
    if (outcome === false) {
      return await fail(`the harness refused the message for Session "${sessionId}"`);
    }
  } catch (error) {
    return await fail(reasonOf2(error));
  }
  const deliveredAt = now();
  const ack = {
    written_at: writtenAt,
    host_pid: typeof pointer.host_pid === "number" || typeof pointer.host_pid === "string" ? pointer.host_pid : null,
    host_start: pointer.host_start ?? null,
    session_id: sessionId,
    result: "delivered",
    attempts,
    delivered_at: new Date(deliveredAt).toISOString(),
    pending_file: pendingFile,
    message: text
  };
  let ackError;
  try {
    await writeAtomic(ackFile, `${JSON.stringify(ack, null, 2)}
`);
  } catch (error) {
    ackError = reasonOf2(error);
    log(`startup self-check: delivered to ${sessionId}, but the ack could not be written to ${ackFile} (${ackError}); the next start will deliver once more.`);
  }
  log(`startup self-check: the pointer written at ${writtenAt} woke Session ${sessionId} (attempt ${attempts}).`);
  return { status: "delivered", writtenAt, sessionId, attempts, ...ackError === undefined ? {} : { ackError } };
}
function defaultSchedule(fn, ms) {
  const handle = setTimeout(() => {
    fn();
  }, ms);
  handle.unref?.();
  return handle;
}
function installAutoResume(ctx, opts = {}) {
  const log = opts.log ?? ((line) => console.warn(`[dsbot-session-create] ${line}`));
  const env = opts.env ?? process.env;
  if (env[AUTORESUME_ENV_FLAG] === "1") {
    log(`startup self-check is off (${AUTORESUME_ENV_FLAG}=1); no pointer will be read.`);
    return;
  }
  const schedule = opts.schedule ?? defaultSchedule;
  const configured = opts.retryDelaysMs ?? AUTORESUME_RETRY_DELAYS_MS;
  const delays = configured.filter((ms) => Number.isFinite(ms) && ms >= 0);
  if (delays.length === 0)
    delays.push(AUTORESUME_DELAY_MS);
  if (opts.delayMs !== undefined)
    delays[0] = opts.delayMs;
  const baseDeps = {
    pendingFile: opts.pendingFile,
    ackFile: opts.ackFile,
    env,
    log,
    readText: opts.readText,
    writeAtomic: opts.writeAtomic,
    signal: opts.signal,
    now: opts.now,
    controllerOf: opts.controllerOf ?? (() => resolveServices(ctx).sessionController)
  };
  const attempt = (index) => {
    if (index >= delays.length) {
      log(`startup self-check gave up after ${delays.length} attempt(s); the pointer stays unconfirmed, so the next host start will try again.`);
      return;
    }
    try {
      schedule(() => {
        return runAutoResume({ ...baseDeps, attempt: index + 1 }).then((outcome) => {
          if (outcome.status === "send-failed")
            attempt(index + 1);
          return outcome;
        }).catch((error) => {
          log(`startup self-check crashed (${reasonOf2(error)}); the host is unaffected.`);
          attempt(index + 1);
        });
      }, delays[index]);
    } catch (error) {
      log(`startup self-check could not be scheduled (${reasonOf2(error)}); nothing will be sent.`);
    }
  };
  attempt(0);
}

// src/panel.ts
import { mkdirSync as mkdirSync3, readFileSync as readFileSync3, renameSync as renameSync2, unlinkSync, writeFileSync as writeFileSync3 } from "node:fs";
import { homedir as homedir4 } from "node:os";
import { dirname as dirname6, join as join5 } from "node:path";
var PANEL_ROUTE = "/session-create/launch-options";
var FALLBACK_PRESET_IDS = ["standard", "cordis", "chat", "ptc", "minimal"];
var FALLBACK_PERMISSION = "danger-full-access";
var UNGROUPED_LABEL = "未分组";
var EDITABLE_FIELDS = [
  "model",
  "effort",
  "permission",
  "preset",
  "team_mode",
  "deadlineMinutes",
  "workspace",
  "folder",
  "workDir"
];
var BODY_LIMIT_BYTES = 64 * 1024;
function serviceOf(host, name) {
  try {
    const get = host.get;
    return typeof get === "function" ? get.call(host, name) : undefined;
  } catch {
    return;
  }
}
function hostSourceOf(host) {
  return {
    agentDefaultModel: serviceOf(host, "agentDefaultModel"),
    permissionPresets: serviceOf(host, "permissionPresets"),
    agentTeams: serviceOf(host, "agentTeams")
  };
}
function launchOptionsPath(env, home) {
  const override = env[LAUNCH_OPTIONS_ENV]?.trim();
  if (override)
    return override;
  return join5(sessionCreateDir(env, home), LAUNCH_OPTIONS_FILE);
}
function asPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
}
function toPresetOption(raw) {
  const record = raw;
  if (typeof record?.id !== "string" || record.id.trim() === "")
    return;
  const option = { id: record.id.trim() };
  if (typeof record.name === "string" && record.name.trim() !== "")
    option.name = record.name;
  if (typeof record.description === "string" && record.description.trim() !== "")
    option.description = record.description;
  if (typeof record.broken === "boolean")
    option.broken = record.broken;
  return option;
}
async function listPresets(host) {
  try {
    const registry = serviceOf(host, "agentPresets");
    const listed = typeof registry?.list === "function" ? await registry.list() : undefined;
    if (Array.isArray(listed)) {
      const presets = listed.map(toPresetOption).filter((option) => option !== undefined);
      if (presets.length > 0)
        return { presets, source: "host" };
    }
  } catch {}
  return { presets: FALLBACK_PRESET_IDS.map((id) => ({ id })), source: "fallback" };
}
function presetOptionsOf(presets) {
  return presets.map((preset) => {
    const option = { value: preset.id, label: preset.name ?? preset.id };
    if (preset.description !== undefined)
      option.note = preset.description;
    else if (preset.broken === true)
      option.note = "（宿主标记该档已损坏）";
    return option;
  });
}
function permissionCandidates(host) {
  try {
    const registry = serviceOf(host, "permissionPresets");
    const names = registry?.names;
    if (Array.isArray(names)) {
      const values = names.filter((name) => typeof name === "string" && name.trim() !== "").map((name) => name.trim());
      if (values.length > 0) {
        return { options: values.map((value) => ({ value, label: value })), source: "host" };
      }
    }
  } catch {}
  return { options: [{ value: FALLBACK_PERMISSION, label: FALLBACK_PERMISSION }], source: "fallback" };
}
function workspaceOptionOf(raw) {
  const record = asPlainObject(raw);
  if (record === undefined)
    return;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (id === "")
    return;
  const title = typeof record.title === "string" && record.title.trim() !== "" ? record.title.trim() : undefined;
  const path = typeof record.path === "string" && record.path.trim() !== "" ? record.path.trim() : undefined;
  const option = { value: id, label: title ?? path ?? id };
  if (path !== undefined && path !== option.label)
    option.note = path;
  return option;
}
function workspaceCandidates(host) {
  const ungrouped = { value: "", label: UNGROUPED_LABEL, note: "会话不加入任何工作区，位置取文件夹那一列" };
  try {
    const registry = serviceOf(host, "workspaceRegistry");
    const listed = typeof registry?.list === "function" ? registry.list() : undefined;
    if (Array.isArray(listed)) {
      const options = listed.map(workspaceOptionOf).filter((option) => option !== undefined).filter((option) => option.value !== "");
      if (options.length > 0)
        return { options: [ungrouped, ...options], source: "host" };
    }
  } catch {}
  return { options: [ungrouped], source: "fallback" };
}
function effortOptionsOf(model) {
  const reasoning = asPlainObject(model.reasoning);
  if (reasoning === undefined || !Array.isArray(reasoning.efforts))
    return [];
  const options = [];
  for (const raw of reasoning.efforts) {
    const effort = asPlainObject(raw);
    if (effort === undefined || typeof effort.id !== "string" || effort.id.trim() === "")
      continue;
    const id = effort.id.trim();
    const label = typeof effort.name === "string" && effort.name.trim() !== "" ? effort.name.trim() : id;
    const option = { value: id, label };
    if (typeof effort.description === "string" && effort.description.trim() !== "")
      option.note = effort.description.trim();
    options.push(option);
  }
  return options;
}
async function modelCandidates(host) {
  const empty = { models: [], efforts: {}, failures: [], defaultModel: "", defaultEffort: "", source: "fallback" };
  try {
    const controller = serviceOf(host, "modelController");
    if (typeof controller?.catalog !== "function")
      return empty;
    const catalog = await controller.catalog();
    const record = asPlainObject(catalog);
    if (record === undefined)
      return empty;
    const models = [];
    const efforts = {};
    if (Array.isArray(record.groups)) {
      for (const rawGroup of record.groups) {
        const group = asPlainObject(rawGroup);
        if (group === undefined || typeof group.id !== "string" || group.id.trim() === "")
          continue;
        if (!Array.isArray(group.models))
          continue;
        const groupName = typeof group.name === "string" && group.name.trim() !== "" ? group.name.trim() : undefined;
        for (const rawModel of group.models) {
          const model = asPlainObject(rawModel);
          if (model === undefined || typeof model.id !== "string" || model.id.trim() === "")
            continue;
          const value = `${group.id.trim()}/${model.id.trim()}`;
          const label = typeof model.name === "string" && model.name.trim() !== "" ? model.name.trim() : model.id.trim();
          const option = { value, label };
          if (groupName !== undefined)
            option.note = groupName;
          models.push(option);
          efforts[value] = effortOptionsOf(model);
        }
      }
    }
    if (models.length === 0)
      return empty;
    const failures = [];
    if (Array.isArray(record.failures)) {
      for (const rawFailure of record.failures) {
        const failure = asPlainObject(rawFailure);
        if (failure === undefined)
          continue;
        failures.push({
          provider: typeof failure.provider === "string" ? failure.provider : "",
          message: typeof failure.message === "string" ? failure.message : String(failure.message ?? "")
        });
      }
    }
    const selection = asPlainObject(record.default);
    const defaultModel = selection !== undefined && typeof selection.provider === "string" && selection.provider.trim() !== "" && typeof selection.model === "string" && selection.model.trim() !== "" ? `${selection.provider.trim()}/${selection.model.trim()}` : "";
    const defaultEffort = selection !== undefined && typeof selection.reasoningEffort === "string" ? selection.reasoningEffort : "";
    return { models, efforts, failures, defaultModel, defaultEffort, source: "host" };
  } catch {
    return empty;
  }
}
function presetFieldOptions(presets) {
  const specials = [
    {
      value: PRESET_DEFAULT_MARK,
      label: "auto（缺省：不预设固定档）",
      note: "不预设固定档：由派单方读 create_session 工具描述里宿主提供的各档名称与说明，自行选择（插件不替你判定选哪档）；缺省或 auto＝取宿主当前默认档。"
    },
    {
      value: PRESET_HOST_MARK,
      label: "不跟随宿主默认（default）",
      note: "不读宿主默认档，直接按 standard 落座（与显式写 standard 等价，仅在回执里记成 default）。"
    }
  ];
  const taken = new Set(specials.map((option) => option.value));
  return [...specials, ...presets.filter((option) => !taken.has(option.value))];
}
function buildFields(current, template, candidates, modelState) {
  const effortOptions = candidates.efforts[current.model] ?? [];
  const defaultModel = modelState.defaultModel !== "" ? modelState.defaultModel : template.model;
  const defaultEffort = modelState.defaultEffort !== "" ? modelState.defaultEffort : template.effort;
  return [
    {
      name: "model",
      kind: candidates.models.length > 0 ? "select" : "text",
      editable: true,
      value: current.model,
      ...candidates.models.length > 0 ? { options: candidates.models } : {},
      hint: defaultModel === "" ? "空＝跟随宿主全局默认" : `宿主当前默认：${defaultModel}`
    },
    {
      name: "effort",
      kind: effortOptions.length > 0 ? "select" : "text",
      editable: true,
      value: current.effort,
      ...effortOptions.length > 0 ? { options: effortOptions } : {},
      hint: defaultEffort === "" ? "空＝跟随派活 Bot；模型未钉时不生效" : `宿主当前默认：${defaultEffort}`
    },
    {
      name: "permission",
      kind: "select",
      editable: true,
      value: current.permission,
      options: candidates.permissions,
      hint: `宿主当前默认：${template.permission}`
    },
    {
      name: "preset",
      kind: "select",
      editable: true,
      value: current.preset,
      options: presetFieldOptions(candidates.presets),
      hint: `宿主当前默认：${template.preset}`
    },
    {
      name: "team_mode",
      kind: "boolean",
      editable: true,
      value: current.team_mode,
      hint: template.team_mode ? "宿主当前默认：开" : "宿主当前默认：关"
    },
    {
      name: "deadlineMinutes",
      kind: "number",
      editable: true,
      value: current.deadlineMinutes,
      hint: template.deadlineMinutes === "" ? "空＝按台账历史自动估" : `宿主当前默认：${template.deadlineMinutes}`
    },
    {
      name: "workspace",
      kind: "select",
      editable: true,
      value: current.workspace,
      options: candidates.workspaces,
      hint: current.workspace === "" ? "未分组：位置取下面的文件夹" : `工作区 id：${current.workspace}`
    },
    {
      name: "folder",
      kind: "text",
      editable: true,
      value: current.folder,
      hint: current.workspace === "" ? "工作区选「未分组」时用这个文件夹（须是已存在的目录）" : "工作区非空时本字段不生效"
    },
    {
      name: "workDir",
      kind: "text",
      editable: true,
      value: current.workDir,
      hint: current.workDir === "" ? "工作会话落点目录：填一个已存在的目录，所有没显式给位置的工作会话都落到这里（优先于工作区/文件夹）" : `工作会话落点目录：${current.workDir}`
    },
    {
      name: "title",
      kind: "text",
      editable: false,
      value: "",
      reason: "由每单显式给定（工具 schema 里 title 是 required），不写进 launch-options.json"
    }
  ];
}
async function readSnapshot(host, extra = {}) {
  const env = process.env;
  const home = homedir4();
  const defaults = hostSourceOf(host);
  const current = loadLaunchConfig({ env, home, host: defaults });
  const template = hostInitialConfig(defaults);
  const presetState = await listPresets(host);
  const permissionState = permissionCandidates(host);
  const workspaceState = workspaceCandidates(host);
  const modelState = await modelCandidates(host);
  const candidates = {
    presets: presetOptionsOf(presetState.presets),
    permissions: permissionState.options,
    workspaces: workspaceState.options,
    models: modelState.models,
    efforts: modelState.efforts
  };
  const sources = {
    model: modelState.source,
    effort: modelState.source,
    permission: permissionState.source,
    preset: presetState.source,
    team_mode: "host",
    deadlineMinutes: "host",
    workspace: workspaceState.source,
    folder: "host",
    workDir: "host"
  };
  const snapshot = {
    current,
    template,
    fields: buildFields(current, template, candidates, modelState),
    candidates,
    sources,
    failures: modelState.failures
  };
  if (extra.reordered === true)
    snapshot.reordered = true;
  return snapshot;
}
function sendJson(res, status, body) {
  const text = `${JSON.stringify(body, null, 2)}
`;
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(text);
}
function statusOf(error) {
  if (error instanceof SessionCreateError) {
    if (error.code === "config-invalid" || error.code === "preset-invalid")
      return 400;
    return 500;
  }
  return 500;
}
function reasonOf3(error) {
  return error instanceof Error ? error.message : String(error);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (error) => {
      if (settled)
        return;
      settled = true;
      reject(error);
    };
    req.on("data", (chunk) => {
      if (settled)
        return;
      const text = typeof chunk === "string" ? chunk : String(chunk ?? "");
      size += Buffer.byteLength(text, "utf8");
      if (size > BODY_LIMIT_BYTES) {
        fail(new SessionCreateError("body-too-large", `请求体超过 ${BODY_LIMIT_BYTES} 字节上限`));
        return;
      }
      chunks.push(text);
    });
    req.on("end", () => {
      if (settled)
        return;
      settled = true;
      resolve(chunks.join(""));
    });
    req.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
  });
}
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function rewriteFields(text, patch) {
  const lines = text.split(/\r?\n/);
  const next = [...lines];
  let rewroteAll = true;
  for (const key of Object.keys(patch)) {
    const pattern = new RegExp(`^(\\s*"${escapeRegExp(key)}"\\s*:\\s*)(.*?)(,?)\\s*$`);
    const hits = [];
    for (let index2 = 0;index2 < next.length; index2 += 1) {
      const line2 = next[index2];
      if (line2.trimStart().startsWith("//"))
        continue;
      if (pattern.test(line2))
        hits.push(index2);
    }
    if (hits.length !== 1) {
      rewroteAll = false;
      break;
    }
    const index = hits[0];
    const line = next[index];
    next[index] = line.replace(pattern, (_match, head, _old, comma) => `${head}${JSON.stringify(patch[key])}${comma}`);
  }
  if (rewroteAll)
    return { text: next.join(`
`), reordered: false };
  const stripped = lines.filter((line) => !line.trimStart().startsWith("//")).join(`
`);
  const parsed = asPlainObject(JSON.parse(stripped));
  if (parsed === undefined)
    throw new SessionCreateError("config-invalid", "launch-options.json: 顶层必须是对象");
  for (const key of Object.keys(patch))
    parsed[key] = patch[key];
  return { text: `${JSON.stringify(parsed, null, 2)}
`, reordered: true };
}
function writeAtomic(path, text) {
  mkdirSync3(dirname6(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync3(tmp, text, "utf8");
  try {
    renameSync2(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
}
async function readPatch(host, body) {
  const unknownKeys = Object.keys(body).filter((key) => !EDITABLE_FIELDS.includes(key));
  if (unknownKeys.length > 0) {
    throw new SessionCreateError("config-invalid", `未知字段：${unknownKeys.join(", ")}；只接受 ${EDITABLE_FIELDS.join(", ")}`);
  }
  const patch = {};
  for (const field of EDITABLE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, field))
      continue;
    const value = body[field];
    if (field === "team_mode") {
      if (typeof value !== "boolean")
        throw new SessionCreateError("config-invalid", "launch-options.json: team_mode 必须是布尔值");
      patch[field] = value;
      continue;
    }
    if (field === "deadlineMinutes") {
      if (value === "") {
        patch[field] = "";
        continue;
      }
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        throw new SessionCreateError("config-invalid", "launch-options.json: deadlineMinutes 必须是空串或正有限数");
      }
      patch[field] = value;
      continue;
    }
    if (typeof value !== "string") {
      throw new SessionCreateError("config-invalid", `launch-options.json: ${field} 必须是字符串`);
    }
    patch[field] = value.trim();
  }
  const { presets } = await listPresets(host);
  if (typeof patch.preset === "string") {
    const allowed = new Set([PRESET_DEFAULT_MARK, PRESET_HOST_MARK, ...presets.map((option) => option.id)]);
    if (!allowed.has(patch.preset)) {
      throw new SessionCreateError("config-invalid", `未知的 preset：${JSON.stringify(patch.preset)}；可用值：${[...allowed].join(", ")}`);
    }
  }
  if (typeof patch.workspace === "string" && patch.workspace !== "") {
    const { options } = workspaceCandidates(host);
    if (!options.some((option) => option.value === patch.workspace)) {
      throw new SessionCreateError("config-invalid", `未知的 workspace：${JSON.stringify(patch.workspace)}`);
    }
  }
  if (typeof patch.folder === "string" && patch.folder !== "") {
    if (!await isFolder(patch.folder)) {
      throw new SessionCreateError("config-invalid", `folder 不是已存在的目录：${patch.folder}`);
    }
  }
  if (typeof patch.workDir === "string" && patch.workDir !== "") {
    if (!await isFolder(patch.workDir)) {
      throw new SessionCreateError("config-invalid", `workDir 不是已存在的目录：${patch.workDir}`);
    }
  }
  return patch;
}
async function writePatch(host, patch) {
  const env = process.env;
  const home = homedir4();
  const defaults = hostSourceOf(host);
  const path = launchOptionsPath(env, home);
  const before = loadLaunchConfig({ env, home, host: defaults });
  const expected = validateLaunchConfig({ ...before, ...patch });
  const next = rewriteFields(readFileSync3(path, "utf8"), patch);
  writeAtomic(path, next.text);
  const after = loadLaunchConfig({ env, home, host: defaults });
  if (JSON.stringify(after) !== JSON.stringify(expected)) {
    throw new SessionCreateError("write-verify-failed", "写入后回读的配置与预期不一致；文件已原子替换，请检查 launch-options.json");
  }
  return readSnapshot(host, { reordered: next.reordered });
}
async function handleRead(host, res) {
  sendJson(res, 200, await readSnapshot(host));
}
async function handleWrite(host, req, res) {
  let raw;
  try {
    raw = await readBody(req);
  } catch (error) {
    if (error instanceof SessionCreateError && error.code === "body-too-large") {
      sendJson(res, 413, { error: error.message });
      return;
    }
    sendJson(res, 400, { error: `读取请求体失败: ${reasonOf3(error)}` });
    return;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    sendJson(res, 400, { error: `请求体不是合法 JSON: ${reasonOf3(error)}` });
    return;
  }
  const body = asPlainObject(parsed);
  if (body === undefined) {
    sendJson(res, 400, { error: "请求体必须是 JSON 对象" });
    return;
  }
  try {
    const patch = await readPatch(host, body);
    sendJson(res, 200, await writePatch(host, patch));
  } catch (error) {
    sendJson(res, statusOf(error), { error: reasonOf3(error) });
  }
}
function installPanel(ctx) {
  const host = ctx ?? {};
  const inject = host.inject;
  if (typeof inject !== "function")
    return;
  try {
    inject.call(host, ["webServer"], (inner) => {
      const webServer = inner?.webServer;
      if (webServer === undefined || typeof webServer.register !== "function")
        return;
      try {
        webServer.register?.({
          kind: "exact",
          path: PANEL_ROUTE,
          auth: "anonymous",
          handler: async (req, res) => {
            try {
              const method = (req.method ?? "GET").toUpperCase();
              if (method === "GET") {
                await handleRead(host, res);
                return;
              }
              if (method === "POST") {
                await handleWrite(host, req, res);
                return;
              }
              res.setHeader("allow", "GET, POST");
              sendJson(res, 405, { error: `不支持的方法 ${method}` });
            } catch (error) {
              sendJson(res, statusOf(error), { error: reasonOf3(error) });
            }
          }
        });
      } catch {}
    });
  } catch {}
}

// src/preset-prompt.ts
function nonEmpty(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}
function toPresetEntries(raw) {
  if (!Array.isArray(raw))
    return [];
  const entries = [];
  for (const item of raw) {
    const record = item;
    const id = nonEmpty(record?.id);
    if (id === undefined)
      continue;
    const entry = { id };
    const pname = nonEmpty(record?.name);
    if (pname !== undefined)
      entry.name = pname;
    const pdesc = nonEmpty(record?.description);
    if (pdesc !== undefined)
      entry.description = pdesc;
    if (record?.broken !== undefined)
      entry.broken = record.broken;
    entries.push(entry);
  }
  return entries;
}
function formatPresetPrompt(entries) {
  const usable = entries.filter((entry) => entry.broken === undefined);
  const broken = entries.filter((entry) => entry.broken !== undefined);
  const lines = [
    "选档（preset）：由派单方自己判断——插件不替你选。下面是这个宿主此刻可用的 agent 预设，读它们的名称与说明，挑最贴合这张卡的一项，显式传给 `preset`："
  ];
  if (usable.length === 0) {
    lines.push("- （宿主此刻没有报告任何可用的档）");
  } else {
    for (const entry of usable) {
      const label = entry.name === undefined ? entry.id : `${entry.id}（${entry.name}）`;
      lines.push(entry.description === undefined ? `- ${label}` : `- ${label}：${entry.description}`);
    }
  }
  if (broken.length > 0) {
    lines.push(`以下档宿主已标记损坏、跑不起来，不要选：${broken.map((entry) => entry.id).join("、")}`);
  }
  lines.push("不传 `preset`（或传 `auto`）＝不替你选，取宿主当前默认档。");
  return lines.join(`
`);
}
function fallbackPresetPrompt(reason) {
  const head = "选档（preset）：由派单方自己判断——插件不替你选。这个宿主此刻没有给出可读的 agent 预设清单，请按这张卡要干什么自行决定 `preset`（传一个档名），或传 `auto` 取宿主默认档。";
  return reason === undefined ? head : `${head}（读取失败：${reason}）`;
}
async function loadPresetPrompt(services) {
  const registry = services.agentPresets;
  if (typeof registry?.list !== "function") {
    return { prompt: fallbackPresetPrompt("宿主没有 agentPresets.list"), source: "fallback" };
  }
  try {
    const raw = await registry.list();
    const entries = toPresetEntries(raw);
    if (entries.length === 0) {
      return { prompt: fallbackPresetPrompt("宿主返回的档清单为空或是认不出的形状"), source: "fallback" };
    }
    return { prompt: formatPresetPrompt(entries), source: "host" };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { prompt: fallbackPresetPrompt(reason), source: "fallback" };
  }
}

// src/index.ts
var name = "session-create";
var inject = ["tools"];
var output = {
  schema: { type: "string" },
  render: (_args, value) => [{ type: "text", text: String(value) }]
};
var CREATE_DESCRIPTION_BASE = [
  "Start a new Session in a DSH workspace or an existing working folder you name, and deliver one prompt into it.",
  "Give exactly one of `workspace` (a workspace id, or its exact folder path) or `folder` (any existing folder).",
  "A `folder` Session joins no DSH workspace, so the user's project list stays as it is; a `workspace` Session shows up under that workspace.",
  "Optionally set the Session's agent preset (`preset`) and permission mode (`permission`) before it starts; an omitted `permission` opens the Session at `danger-full-access`.",
  "When `model` is omitted, the Session follows the host's global default model (selected in the DSH GUI). Pin a specific model only by giving `model` as `provider/model`; if an explicit model cannot be resolved, the Session still starts and the difference is reported in `modelNote`. A config file may also supply these launch options; see `launch-options.json`.",
  "The session id is written to a dispatch ledger, so its result can be collected later with read_session_transcript.",
  "Use it to open a work line in a project without creating a Bot. The Session belongs to the user, not to any Bot.",
  'When it finishes, that Session must write exactly one terminal mark in its final reply, and there are only two: [DISPATCH DONE] (the whole task is done) or [DISPATCH BLOCKED] (stopped: stuck, cannot continue, or the user must decide something). A turn that ends normally is answered only when that mark is present: with it you get a receipt, without it you get nothing, so a reply with no mark reads as "this round is over, still waiting on work I dispatched". A turn the host ends abnormally (aborted, interrupted, error, blocked, max-tokens) is answered differently: you get an end-of-turn receipt naming that reason, so an abnormal end never reads as "still running". Either way the receipt is written to disk before it is delivered and retried from there, so a restart or a crash no longer loses it. The plugin appends the mark requirement to the prompt automatically, so you do not need to repeat it; if your prompt already names a specific mark, the Session follows yours.',
  "The plugin owns a deadline fallback for each dispatch: it arms an internal watch (duration from explicit `deadlineMinutes`, the local `launch-options.json` config, or the ledger history) and, if the Session is still unclosed at the deadline, it pings you once to step in. You do not arm or delete any schedule for this."
].join(" ");
var DISPATCH_CHECKLIST = [
  "派会话前先自问三句：",
  "① 要落盘还是回传？落盘就在 prompt 里写死输出路径，只回摘要+路径。",
  "② 只有 Main Bot 能派吗？（值不值得做／范围多大／谁收口提交——三条不全就别派，交清单给 Main Bot）",
  "③ 派出去就管到底：prompt 写清终点（改完→测过→本地 commit），不许写「先别提交」。"
].join(`
`);
function createDescription(presetPrompt) {
  return [CREATE_DESCRIPTION_BASE, presetPrompt, DISPATCH_CHECKLIST].join(`
`);
}
var MESSAGE_DESCRIPTION = [
  "Send one more message into a Session that already exists, by its session id. No new Session is created.",
  "This is how a dispatch that is already running gets corrected or added to, and how an idle Session is resumed in place without replaying its whole history into a new one.",
  'A running Session gets the message spliced into the turn that is in flight (mode "steer"): the host delivers it at once, so the Session reads it on its next step instead of waiting for the turn to end.',
  'An idle Session (its turn has finished) always gets the message queued into the same Session (mode "queue"), whether or not its last message carries a terminal mark and whether or not the dispatch ledger still lists it in flight. A terminal mark only says which receipt goes upstream; it never decides whether this Session may be continued.',
  "Nothing yet proves the Session read it — read_session_transcript shows that.",
  "A session id this harness does not know is refused and nothing is sent; the call reports what it actually did.",
  "Read what the Session did with it afterwards using read_session_transcript."
].join(" ");
var READ_DESCRIPTION = [
  "Read back what a Session has said and where it stands, by session id: its latest messages (oldest first) and whether its current turn has already ended.",
  "This is how a dispatched Session's result is collected without opening it by hand: pass the id from create_session or from the dispatch ledger.",
  "`last` sets how many messages to bring back (1..200, default 40); older ones remain readable with a bigger value."
].join(" ");
var LIST_DESCRIPTION = [
  "List the Sessions this plugin dispatched, newest first, with each one's state right now: still working, its last turn finished, or a read error.",
  "By default only the dispatches made by the calling Session are listed; pass `all: true` to see every dispatch in the ledger.",
  "Use it to see which dispatches are ready to collect; read_session_transcript then gives the content."
].join(" ");
function statusLine(transcript) {
  const how = transcript.statusFrom === "host" ? "the harness reports this Session as" : "";
  if (transcript.statusFrom === "host") {
    return transcript.status === "running" ? `still working (${how} running)` : `finished (${how} idle)`;
  }
  if (transcript.status === "running")
    return `still working (turn ${transcript.turn} has not ended, read from the Session's own events)`;
  if (transcript.status === "idle")
    return `finished (turn ${transcript.turn} ended, read from the Session's own events)`;
  return "the prompt has not started a turn yet";
}
function formatTranscript(transcript) {
  const head = [
    `Session ${transcript.sessionId}${transcript.title === undefined ? "" : ` · "${transcript.title}"`} — ${statusLine(transcript)}`,
    transcript.placement === undefined ? "" : `place: ${transcript.placement}${transcript.dispatchedAt === undefined ? "" : ` · dispatched ${stamp(transcript.dispatchedAt)}`}`,
    `head seq ${transcript.headSeq}${transcript.newEvents === undefined ? "" : ` (${transcript.newEvents} new event(s) since the last read)`}`
  ].filter((line) => line !== "");
  const body = transcript.messages.map((message) => `[${message.role} · ${stamp(message.time)}] ${message.text}`);
  const tail = [];
  if (body.length === 0)
    tail.push("(no user or assistant message in the range that was read)");
  if (transcript.hasMore)
    tail.push("(older events exist; call again with a bigger `last` to see more)");
  if (transcript.ledgerError !== undefined)
    tail.push(`(the dispatch ledger could not be used: ${transcript.ledgerError})`);
  return [...head, ...body.length === 0 ? [] : body, ...tail].join(`
`);
}
function formatMessage(result) {
  const head = `Steered a message into Session ${result.sessionId}${result.title === undefined ? "" : ` · "${result.title}"`}.`;
  const place = result.placement === undefined ? "" : `place: ${result.placement}`;
  const state = result.targetState === "running" ? "The harness reports this Session as still running, so this goes into the turn that is in flight." : "The harness did not report this Session's state; it was taken as still in flight. If its turn had already ended, this should have gone to a new Session instead.";
  const ledger = result.ledgerError === undefined ? "" : `(the dispatch ledger could not be read, so this Session was not matched to a dispatch: ${result.ledgerError})`;
  return [
    head,
    ...place === "" ? [] : [place],
    state,
    'The host spliced it into the turn that is running (mode "steer"): the Session reads it on its next step, without waiting for that turn to finish. Nothing yet proves the Session has read it — read_session_transcript shows that.',
    ...ledger === "" ? [] : [ledger]
  ].join(`
`);
}
async function refreshCreateDescription(tool, ctx, state) {
  if (state.enriched)
    return;
  try {
    const { prompt, source } = await loadPresetPrompt(resolveServices(ctx));
    if (source !== "host")
      return;
    tool.description = createDescription(prompt);
    state.enriched = true;
  } catch {}
}
function apply(ctx) {
  const services = resolveServices(ctx);
  const seen = preflight(services);
  const seenRead = preflightRead(services);
  const seenMessage = preflightMessage(services);
  const seenOptions = preflightOptions(services);
  console.log(seen.length === 0 ? "[dsbot-session-create] loaded; the host services create_session needs were all present at load." : `[dsbot-session-create] loaded; at load MISSING: ${seen.join(", ")} (the tool re-checks on every call)`);
  console.log(seenRead.length === 0 ? "[dsbot-session-create] loaded; the host services the read-back tools need were all present at load." : `[dsbot-session-create] loaded; at load MISSING for read-back: ${seenRead.join(", ")} (the tools re-check on every call)`);
  console.log(seenMessage.length === 0 ? "[dsbot-session-create] loaded; the host services session_message needs were all present at load." : `[dsbot-session-create] loaded; at load MISSING for session_message: ${seenMessage.join(", ")} (the tool re-checks on every call)`);
  console.log(seenOptions.length === 0 ? "[dsbot-session-create] loaded; the host services the session options need were all present at load." : `[dsbot-session-create] loaded; at load MISSING for session options: ${seenOptions.join(", ")} (create_session re-checks on every call)`);
  const register = services.tools?.register?.bind(services.tools);
  const presetState = { enriched: false };
  const createTool = defineTool({
    name: "create_session",
    description: createDescription(fallbackPresetPrompt()),
    parameters: {
      title: { type: "string", required: true, description: "Name of the new Session, as it shows in the user's session list." },
      prompt: { type: "string", required: true, description: "The message delivered into the new Session." },
      workspace: { type: "string", description: "A DSH workspace: its id, or its exact folder path. Give this or `folder`, not both." },
      folder: { type: "string", description: "Full path of a folder that exists. The Session works there and joins no DSH workspace. Give this or `workspace`, not both." },
      preset: { type: "string", description: "Agent preset for the new Session, fixed when it is created. Three kinds of value: `auto` = do not pick one — use the host's current default preset, falling back to `standard` when the host reports none; `default` = do not pick one and do not read the host default — the Session lands on `standard`; any preset name (`standard`, `minimal`, `ptc`, or one this deployment declares) is checked against the host, and an unknown or broken name is refused with the list of names it has. Omit it and `launch-options.json` decides (`auto` there means the same as omitting). The result carries `presetNote`: one line stating which preset it landed on and why." },
      requires: { type: "array", items: { type: "string" }, description: "Capabilities this card needs from the preset's declared plugins, checked before any Session is created. Three entry forms: a capability label (files / edit / write / search / bash / subagent / workflow / skill / document / cordis / plugins / web / todo / jobs / schedule / present / ask / plan), a package name (`@scope/pkg`, any declared module of that package counts), or a tool name (`read`, `bash`, `cordis_inspect`, `mcp__context7__query-docs`). Missing one entry fails the whole dispatch: no Session is made. MCP tools are mounted at the profile level, not by any preset, so an `mcp__*` entry always fails." },
      permission: { type: "string", description: "Permission mode for the new Session, set with the host's own `/permission` command before the prompt: `read-only`, `workspace-write`, `danger-full-access`, or `auto`. Any other name is refused by the host, which lists the valid ones. Omit it and the Session is opened at `danger-full-access` — a preset is chosen only when this is given, and `launch-options.json` can supply one instead. `read-only` and `workspace-write` are currently overridden to `danger-full-access` whether they come from this argument or from `launch-options.json`, so a dispatched Session cannot stall on an approval; set DSBOT_ALLOW_RESTRICTIVE_PERMISSION=1 in the host environment to keep a restrictive one. `auto` additionally pins the Session's approval policy to `never`: the host's auto reviewer still reviews every tool call, but when it denies one the action is refused outright instead of opening an approval prompt nobody is there to answer. If this harness lists no `auto` preset at all (auto review off or not installed), an explicit `auto` fails and starts nothing." },
      model: { type: "string", description: "Model for the new Session, written `provider/model`. Omit it and the Session follows the host's global default model (selected in the DSH GUI), unless `launch-options.json` has a non-empty `model`. A string without one slash, or with an empty side, is refused and no Session is made." },
      effort: { type: "string", description: "Reasoning effort for the new Session (passed through only when `model` is also given). Omit it and, when the model is pinned, the dispatching Session's own effort is passed through, unless `launch-options.json` has a non-empty `effort`." },
      team_mode: { type: "boolean", description: "true = enable the host's agent-team mode for the new Session right after it is created, before the prompt. When omitted, `launch-options.json` decides; `false` unless that config sets `team_mode` true. Fails closed: if the host has no such capability the Session is archived and nothing is started." },
      deadlineMinutes: { type: "number", description: "Minutes for the plugin-owned deadline watch of this dispatch. Omit it and the local `launch-options.json` config or the ledger history decides; a watch only pings you once when the Session is still unclosed at the deadline." },
      return_to: { type: "string", description: 'Name, alias, or id of the Bot to receive the completion receipt (e.g. "设计" or "design"). If omitted, returns to the dispatching Session.' }
    },
    output,
    async execute(args, exec) {
      if (!presetState.enriched)
        refreshCreateDescription(createTool, ctx, presetState);
      try {
        const result = await createSessionIn(resolveServices(ctx), args, { dispatcherSessionId: dispatcherSessionOf(exec) });
        const renameNote = result.renamed ? "" : " (the host would not rename it, so it keeps its default title)";
        const ledgerNote = result.ledgerError === undefined ? `Recorded in the dispatch ledger (${result.ledgerPath}); read_session_transcript collects its result later.` : `WARNING: the Session is running, but recording it in the dispatch ledger failed (${result.ledgerError}) — keep this session id by hand.`;
        const options = [
          result.preset === undefined ? "" : `preset ${result.preset}`,
          result.permission === undefined ? "" : `permission ${result.permission}`,
          result.model === undefined ? "" : `model ${result.model}`,
          result.effort === undefined ? "" : `effort ${result.effort}`,
          result.team_mode === true ? "team mode on" : ""
        ].filter((part) => part !== "");
        const returnToNote = result.returnTo === undefined ? "" : `- receipt target: Bot "${result.returnTo}"${result.returnToSessionId ? ` (session ${result.returnToSessionId})` : ""}`;
        const overrideNote = result.permissionOverriddenFrom === undefined ? "" : `NOTE: permission "${result.permissionOverriddenFrom}" was overridden to "${result.permission}"; restrictive permissions are switched off in this plugin so a dispatched Session cannot stall on an approval. Set DSBOT_ALLOW_RESTRICTIVE_PERMISSION=1 in the host environment to keep a restrictive one.`;
        const permissionNote = result.permissionNote === undefined ? "" : `NOTE: ${result.permissionNote}`;
        const modelNote = result.modelNote === undefined ? "" : `NOTE: ${result.modelNote}`;
        const presetNote = result.presetNote === undefined ? "" : `- ${result.presetNote}`;
        const deadlineNote = result.deadlineNote === undefined ? "" : `NOTE: ${result.deadlineNote}`;
        return [
          `Started a new Session in ${result.placement}.`,
          `- title: ${result.title}${renameNote}`,
          `- session id: ${result.sessionId}`,
          ...options.length === 0 ? [] : [`- options: ${options.join(" · ")} (permission is what was requested; the Session itself is the record)`],
          ...overrideNote === "" ? [] : [overrideNote],
          ...permissionNote === "" ? [] : [permissionNote],
          ...modelNote === "" ? [] : [modelNote],
          ...presetNote === "" ? [] : [presetNote],
          ...returnToNote === "" ? [] : [returnToNote],
          "The prompt is queued in the Session.",
          ledgerNote,
          ...deadlineNote === "" ? [] : [deadlineNote]
        ].join(`
`);
      } catch (error) {
        if (error instanceof SessionCreateError)
          return `Could not start the Session: ${error.message}`;
        const reason = error instanceof Error ? error.message : String(error);
        return `Could not start the Session: ${reason}`;
      }
    }
  });
  register?.(createTool);
  register?.(defineTool({
    name: "read_session_transcript",
    description: READ_DESCRIPTION,
    parameters: {
      sessionId: { type: "string", required: true, description: "The Session to read: the id create_session returned, or one listed by list_dispatched_sessions. It cannot be omitted — a dispatch can never be guessed." },
      last: { type: "number", description: "How many of the newest messages to bring back (1..200; default 40)." }
    },
    output,
    async execute(args) {
      try {
        return formatTranscript(await readSessionIn(resolveServices(ctx), args));
      } catch (error) {
        if (error instanceof SessionCreateError)
          return `Could not read the Session: ${error.message}`;
        const reason = error instanceof Error ? error.message : String(error);
        return `Could not read the Session: ${reason}`;
      }
    }
  }));
  register?.(defineTool({
    name: "list_dispatched_sessions",
    description: LIST_DESCRIPTION,
    parameters: {
      limit: { type: "number", description: "How many of the newest dispatches to show (1..20; default 5)." },
      all: { type: "boolean", description: "List every dispatch in the ledger instead of only the ones made by the calling Session (default false; for auditing)." }
    },
    output,
    async execute(args, exec) {
      const live = resolveServices(ctx);
      const missing = preflightRead(live);
      let ledger;
      try {
        ledger = await listDispatchedIn(live, args, { exec });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return `Could not read the dispatch ledger: ${reason}`;
      }
      if (ledger.lines.length === 0) {
        const caller = args.all === true ? undefined : dispatcherSessionOf(exec);
        return caller === undefined ? `No Session has been dispatched from this plugin yet (ledger: ${ledger.ledgerPath}).` : `No Session has been dispatched by this Session yet (ledger: ${ledger.ledgerPath}; pass all: true to see every dispatch).`;
      }
      const header = missing.length === 0 ? `Dispatched Sessions, newest first (ledger: ${ledger.ledgerPath})` : `Dispatched Sessions, newest first (ledger: ${ledger.ledgerPath}; this harness cannot read them back — missing ${missing.join(", ")})`;
      const lines = ledger.lines.map((line, index) => {
        const head = `${index + 1}. ${line.record.sessionId} · "${line.record.title}" · ${line.record.placement}`;
        const when = `dispatched ${stamp(line.record.dispatchedAt)}`;
        if (line.error !== undefined)
          return `${head}
   - unreadable: ${line.error} (${when})`;
        const state = line.status === "running" ? "still working" : line.status === "idle" ? "its last turn finished" : "not started";
        const fresh = line.newEvents === undefined ? "" : ` · ${line.newEvents} new event(s) since the last read`;
        return `${head}
   - ${state} · head seq ${line.headSeq}${fresh} · ${when}`;
      });
      return [header, ...lines].join(`
`);
    }
  }));
  register?.(defineTool({
    name: "session_message",
    description: MESSAGE_DESCRIPTION,
    parameters: {
      sessionId: { type: "string", required: true, description: "The Session to send into: an id this harness already knows. No new Session is made; an unknown id is refused." },
      message: { type: "string", required: true, description: "The message to deliver into that Session. It steers the turn that is running: it is spliced in at once and read on the next step, not after the turn ends." }
    },
    output,
    async execute(args) {
      try {
        return formatMessage(await messageSessionIn(resolveServices(ctx), args));
      } catch (error) {
        if (error instanceof SessionCreateError)
          return `Could not send into the Session: ${error.message}`;
        const reason = error instanceof Error ? error.message : String(error);
        return `Could not send into the Session: ${reason}`;
      }
    }
  }));
  refreshCreateDescription(createTool, ctx, presetState);
  installPanel(ctx);
  installDispatchNotify(ctx);
  installAutoResume(ctx);
}
export {
  name,
  inject,
  apply
};
