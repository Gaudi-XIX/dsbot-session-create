# 变更记录

按提交日期记。发布到 npm 的版本号以本文件与 `package.json` 一致。

## 未发布（Unreleased）

> 产品对齐（PRODUCT.md 第 2、4 条）：本段不绑新版本号，补两条文档与测试口径——回执去重键第二分量的混合单位说明，以及测试临时根 `.tmp` 零残留的机械断言。

**新增开关「接受可变工作区」（`allowVariableWorkspace`，默认 `false`）；`folder`/`workDir` 落位统一映射到所属已注册工作区，不再生成未分组会话**

- **成因**：`create_session` 此前允许调用方任意显式传 `workspace`/`folder`，且 `folder` 直接按 `cwd` 建会话（未分组，不进任何工作区项目列表）。用户要求把「位置可否由调用方指定」做成设置里的开关：关闭时一律只用设置里的默认落点；打开时允许显式位置，但绝不允许生成未分组会话——`folder` 必须解析到包含它的已注册工作区。
- **改动**：`src/config.ts` 的 `LaunchConfig` 新增 `allowVariableWorkspace: boolean`（`DEFAULT_LAUNCH_CONFIG` 默认 `false`，模板 JSON 与注释同批改）；`validateLaunchConfig` 用新增的 `validateOptionalBoolean` 读取，缺字段按 `false`（老配置向后兼容），非布尔值 `config-invalid`。`src/core.ts`：`createSessionIn` 在读完配置、合并默认位置之前，若开关关闭且调用方显式传了 `workspace`/`folder` 则抛 `workspace-override-disabled`、不建会话；`resolvePlacement` 的 folder 分支改为先验目录存在，再用新增的 `findOwningWorkspace`/`isPathInsideOrEqual`/`normalizePathForMatch` 在 `workspaceRegistry.list()` 里按路径前缀最长匹配找所属工作区（大小写不敏感、统一分隔符、`D:\foo` 不命中 `D:\foobar`），命中则返回 `{ workspaceId }`，找不到或该工作区无 id 抛 `folder-outside-workspace`；`workspace` 分支（id 或精确路径）语义不变。`mergeLaunchConfig` 仍把配置 `workDir` 注入 `folder` 位，因此配置 `folder`/`workDir` 与显式 folder 走同一条映射。`src/index.ts` 工具描述与 `workspace`/`folder` 参数说明改写。`src/panel.ts` 的 `EDITABLE_FIELDS` 加 `allowVariableWorkspace`、`buildFields` 加布尔行、`sources` 标 `host`、`readPatch` 接受布尔值；`client/types.ts` 的 `FieldName`/`LaunchView` 加该字段，`client/config-form.ts` 的 `LABELS` 加「接受可变工作区」。`README.md` 同步工具参数、落位区别、配置字段表、表单与失败表。测试：`config.test.ts`（默认/缺字段/错类型/模板）、`core.test.ts`（开关关时显式 folder/workspace 被拒、旧配置缺字段按 false、开关开时 folder→所属工作区含 defws/Pocket 与 DSBOT 例子及大小写/边界、工作区外 `folder-outside-workspace`、配置 folder/workDir 映射、原有 folder 落位改断言为 workspaceId）、`panel.test.ts`（10 行快照、开关保存/回读/错类型 400）、`client-bundle.test.ts`（10 字段渲染）、`plugin.test.ts`/`notify.test.ts`/`read.test.ts`/`receipt-target.test.ts`（环境配置改为开启可变工作区并注册临时目录所属工作区）。
- **边界**：权限、preset、回执、台账、单飞语义与 `workspace` 显式解析不动；只改位置解析并新增开关。`allowVariableWorkspace=false` 时配置里的默认 `workspace` 与非空 `folder`/`workDir` 照常可用（它们不是调用方显式传入）。错误信息只含参数名与安全路径，不含 prompt 正文或密钥。未改真实 `launch-options.json`、未重启宿主。
- **实测读数**：`bun test` = **409 pass / 0 fail / 1669 expect() calls / 15 files**（bun 1.3.13）；`bun run build` → `index.js` **168,478 字节**（sha256 `e1612c67d05d09961144442666775d1b84c04e91d30693b2597fb7503332dfec`）；`bun run build:client` → `dist/client.js` **13,703 字节**（sha256 `e1c731831c788ed555979f9abcbe2efbe88f2e5a39577b9d7dbe0566932dc559`）。三种位置场景实测：开关关时显式 folder/workspace 均报 `workspace-override-disabled` 且 `create` 零调用；开关开时 `D:\defws\dsh-pocket-glide`→`D:\defws` 工作区、`D:\DSBOT\plugins\dsbot-session-create`→`D:\DSBOT` 工作区（`findOwningWorkspace` 直测，大小写不敏感与 `D:\foo`/`D:\foobar` 边界同测）；工作区外目录报 `folder-outside-workspace` 且不建会话。

**权限配置真实生效：`permission` 原值下发、受限档压 `never`；`workspace` 落位真正挂入工作区（workspaceId）**

- **成因**：① `src/core.ts` 的 `guardRestrictivePermission` 把 `read-only` / `workspace-write` 悄悄改写成 `danger-full-access`，配置与工具参数都过这一道闸——用户设的权限不生效（用户认定为 BUG）；且靠环境变量 `DSBOT_ALLOW_RESTRICTIVE_PERMISSION` 才放行，属隐式覆盖前提。② `resolvePlacement` 的 workspace 分支自 0.11.0 起只返回 `{ cwd: found.path }`，会话借工作区路径当 cwd、不真正进工作区项目列表（`Gaudi-XIX/dsbot-session-create#1` 报告的落位漂移同源）。
- **改动**：`src/core.ts` 删除 `guardRestrictivePermission` 与 `DSBOT_ALLOW_RESTRICTIVE_PERMISSION` 全部口径；`mergeLaunchConfig` 不再跟踪 `permissionFromConfig`；`permission` 原样下发给宿主。`auto` 与受限档（`read-only` / `workspace-write`）建好会话后都调 `applyDenyOnly` 把审批策略压成 `never`（`session.append('approval/policy', …)`，`AUTO_APPROVAL_POLICY` 更名 `DENY_ONLY_APPROVAL_POLICY`）；新增 `assertDenyOnlyWritable`：建会话之前探派活会话的 `session.append`，缺失就 `host-missing` 不建会话（fail-closed），建后写失败仍归档并整单失败。删除 `SessionOptions` / `CreateResult` / `DispatchRecord` / 失败台账里的 `permissionOverriddenFrom`（不再有改写，字段是死代码）。`resolvePlacement` workspace 分支改返回 `{ workspaceId: found.id }`（id 缺失仍报 `workspace-unknown`），folder 分支仍 `cwd`。`src/index.ts` 工具 `permission` 描述改写为「原值生效 + 受限档压 never」，删除 `overrideNote`。`src/config.ts` 注释、`src/panel.ts` 工作区提示、`README.md`（工作区/文件夹区别、权限档、台账字段）同批改到新口径。live `launch-options.json`（`D:\AgentData\dsh\data\bot\session-create\launch-options.json`）改为 `workspace = "D:\\work-session"`、`workDir = ""`，`permission` 保留 `danger-full-access`，清掉残留字段。
- **边界**：`danger-full-access` 仍是不传 `permission` 时的缺省值，但不作为硬编码目标、也不改写任何显式档。`preset` / `model` / `effort` / `team_mode` / `requires` / 回执门 / 台账语义不动。`workspaceId` 与 `cwd` 互斥由宿主 `sessionController.create` 保证。
- **实测**：`bun test` / `bun run build` / `bun run build:client` 结果见下（提交前由 LEAD 复核）。

**热路径读缓存与标记批量落盘：`readLedger` / `readOutbox` 文件没变不再重读；`markRead` / `markNotified` 改 600 ms 合并写；`runProgressScan` / `reconcileOnce` 一次 pass 一份账**

- **成因**：`readLedger` 每调一次就整份 `readFile` + 逐行 `JSON.parse`（运行现场 98,751 B / 115 行），`readOutbox` 每次整份 `JSON.parse`（57,568 B / 1,703 行）；而 `readSessionIn` 读完转写必写一次 `markRead`，`markRead` 又走 `appendDispatch` → 同步 `trimLedgerLocked`（trim 自己再读一遍台账与回执账）——一次读转写 = 2 次台账全量读 + 1 次回执账全量读 + 1 次追加写。`runProgressScan` 每个派单方各读一次 `bot/state.json`，`reconcileOnce` 同一次 pass 读两次回执账、调两次 `progressTick`。20 秒堆采样里 `readLedger` 占 217 MB、`readOutbox` 占 92 MB（`docs/ops-dsh-lag-findings-20261222.md` §7）。
- **改动**：新增 `src/file-cache.ts`——stat 键槽缓存层（`dev:ino:size:mtimeMs` 四值全等才算命中，`readThrough` / `installSlot` / `invalidateSlot` / `cacheStats` / `resetCacheStats`，槽上限 64，解析异常不装槽）。`src/core.ts`：台账读走缓存、命中返回 `records.slice()`；`appendDispatch` 追加后就地更新账槽并按字节增量校验，**不再同步 trim**；`markRead` / `markNotified` 只改内存账槽并进合并队列（默认 600 ms，`DSH_SESSION_CREATE_MARK_FLUSH_MS` 覆盖，夹 100–5000 ms，定时器 unref），新增 `flushLedgerWrites()`；修剪改由节拍内 `index.size > LEDGER_MAX_SESSIONS` 触发、公开 `trimLedger` 先 flush 再剪（100 会话上限 / 回执账引用保护 / deadline 样本下限 / 记废补账四段语义不动）；`readBotState` 走同一层缓存，`resolveDispatcherTarget` / `resolveBotOfSession` 接受已读 `botState`，`runProgressScan` 整场只读一次；`armFromOutbox(entries?)` 复用调用方已读回执账，`reconcileOnce` 删掉两处重复 `progressTick`（只留 `armFromOutbox` 内那一处）。`src/outbox.ts`：`readOutbox` 走缓存、`writeOutbox` 写后按字节数校验装槽，坏 JSON / 非数组两条抛错边界一字不改。新增 `scripts/probe-hotpath.ts` 可复跑读数探针。
- **边界**：硬杀进程最多丢一个 600 ms 窗口内的标记（进程内重复投递另有 `notified` 集合挡，跨实例靠 `notifiedAt` / `lastReadSeq`；后果只是重启后可能补投一条已投过的回执，不改变任何一条投递判定的方向）。缓存键在 `ino` 恒 0 或 `mtime` 秒级分辨率的文件系统上会退化成 `size` 单格（本机 NTFS 实测四格都是真值格），已写进 README。只 append 不标记的进程靠冷启动第一次追加挂起的那一拍建槽并按 `index.size` 修剪，不无界增长。
- **实测读数**（2026-12-22，worktree `D:/DSBOT/_worktrees/sesscreate-hotpath-cache`，基线 `b04a850`）：`bun test` = **464 pass / 0 fail / 1833 expect / 17 files**（基线 440 pass / 0 fail / 1743 expect / 15 files，净增 24 例、2 个测试档）；`bun run build`（bun 1.3.13）→ `index.js` **202,571 字节**（sha256 `2fc7874be855e96fd8919fa60456b39ad71e3f3c7cd4bc3de4a8052d00508862`）。探针（100 会话 / 115 行 / 98,004 B 台账 + 57,639 B 回执账，跑 1000 次 `readLedger` + 1000 次 `readOutbox`）：`wall_ms` **557.547 → 102.461**、`cpu_ms` **610.0 → 109.0**、`heap_used_delta` **3,697,065 → 61,973 B**、`reads` **unavailable(baseline) → 0（2000 次调用全命中）**；同尺一次 reconcile pass `reconcile_pass_ms` **121.589 → 86.918**，真实读只剩 1 次 `bot/state.json`。宿主侧 `session/list` 延迟、私有内存等运行态读数需重启后由用户侧观察，不在本卡取证面。

**新增配置项 `workDir`（工作会话落点目录）**

- **成因**：Bot 会话留在 `D:\DSBOT`，派出去的工作会话需要统一落到一个独立目录（如 `D:\work-session`）两边分开。此前 `launch-options.json` 只有通用的 `workspace`/`folder` 两个默认位置键，没有专门表达「工作会话落点目录」的项，用户得借用 `folder` 且含义不清。
- **改动**：`src/config.ts` 的 `LaunchConfig` 8→9（新增 `workDir: string`），`DEFAULT_LAUNCH_CONFIG`、模板 JSON 与模板注释同批改；`workDir` 走既有的 `validateOptionalString`（缺省空串、写了必须是字符串），老配置照旧可读。`src/core.ts` 的 `mergeLaunchConfig` 位置定序由「显式 > 配置 workspace > 配置 folder」改为「显式 > 配置 workDir > 配置 workspace > 配置 folder」——`workDir` 非空时以 `folder` 位注入（`options.folder = config.workDir`），显式参数仍最高优先。`src/panel.ts`：`EDITABLE_FIELDS` 加 `workDir`、`buildFields` 加一行文本字段、`sources` 标 `host`、`readPatch` 加「非空必须是已存在目录」校验（与 `folder` 同口径）。`client/types.ts` 的 `FieldName`/`LaunchView` 加 `workDir`；`client/config-form.ts` 的 `LABELS` 加「工作会话落点目录」。字段数 8→9、快照 fields 9 行→10 行，相关注释与断言同批改。`README.md` 配置表、定序说明、表单与 GET/POST 描述同批更新。
- **边界**：`preset`/`permission`/`model`/`effort` 等其余键语义不动；`workDir` 只是多一个默认位置来源，不改变工具显式参数优先的既有规则。设为非空且目录不存在时按 `folder-missing` 整单失败、不建会话（与 `folder` 一致）。改动须重启宿主装载新代码后才在运行态生效；`launch-options.json` 里此刻没有 `workDir` 键，需重启后经设置表单保存或直接改文件填入。
- **实测读数**：`bun test` = 427 pass / 0 fail / 1709 expect / 13 files（基线 423 pass，净增 4 例：panel 1 条 POST 落盘回读、core 3 条位置定序）；`bun run build`（bun 1.3.13）→ `index.js` 191,700 字节（sha256 `7aa96ee9d5d2d3e7db4a74245af17983ca1a3a58d41a82bfda8633177556bf44`）；`bun run build:client` → `dist/client.js` 19,928 字节（sha256 `49319dad4b0d49a05825cb21207521cd7e021291bcecf2519c69f5dea3264b81`）。**注意**：`dist/client.js` 此前自 `10f897c`（客户端进度阈值表单入源码）起一直没重建，HEAD 产物缺整块进度表单；本次重建把它一并补进，故 `dist/client.js` 的 diff 比「只加 workDir 一行标签」大，属补回既有源码而非本卡新增。

**文档与测试口径补正**

- **回执去重键单位补正**（`README.md`）：`receiptId = <sessionId>@<headSeq>` 的第二分量是**混合单位**——能读到终态 assistant 回复的收口账（有标记的完成回执、末条无标记的记废）取该条消息的事件序号 `reply.seq`；读不到回复的记废与异常收尾的结局账取收口时刻 `endTime`（毫秒）。同步改写 README「记什么」字段括注、「去重键」说明，以及「派活方已读过终态就不再重投」一节的门限适用面（`lastReadSeq >= headSeq` 只对能读到终态消息的完成回执成立）。形参正名 `terminalKey` 见 0.17.0「回执去重键正名」条。
- **测试临时根 `.tmp` 零残留断言**（`test/helpers/tmp-root.ts`）：`uniqueTmpRoot` 内注册 `afterAll`——删本文件临时根后 `readdirSync(TMP_BASE)` 非空即 `throw`，让跑后 `.tmp` 留残留时 `bun test` 变红；断言与测试文件执行顺序无关。

## 0.17.0 · 2026-12-20

> 产品对齐（PRODUCT.md 第 2、4 条）：这一版补的是「有始有终」——以前只有回执和到期两种视角，看不见「在跑但不出活」；新增的纯脚本自查让空闲无终态、在跑无新事件都成为能送到派活人手里的结局，没有人应答时也照常推进。

**进度问询：按固定节拍做纯脚本自查（空闲无终态探询、在跑无新事件标记、未收口分档汇总），并补回执键正名与测试临时根收口**

- **新增进度问询**（`src/progress-inquiry.ts` +655、`src/config.ts`、`src/core.ts`、`test/progress-inquiry.test.ts`、`test/progress-scan.test.ts`）：回执与 deadline 都只能看见「安静下来的会话」和「过了 dueAt 的会话」，看不见「在跑但不出活」。新增每 30 分钟一次的只读自查（挂在既有单槽定时器上，台账无欠账时整个摘掉；进程起来先扫一次），纯整数与时间戳比较、无模型判断、不问用户、不动台账业务字段：
  - **空闲且无终态**：`status === 'idle'`、台账无 `notifiedAt`、回执账无已收口 receipt、状态账无 `settledAt`，且空闲已过 `idleMinutes` → 向被派会话自己投一条探询（带标题、sessionId、闲置分钟数与第几次），同一会话两次至少隔 `inquiryCooldownMinutes`，最多 `inquiryMaxPerSession` 次。
  - **在跑但无新事件**：`status` 非 idle、宿主 `session.seq` 与上次观测相同、已过 `stallMinutes` → 只向派单方投一条标记，不往被派会话里插话；同一段停滞只报一次，seq 一变即可再报。
  - **不可判定**：宿主解析不出会话或没给 `status` → 一条都不发，只留一行日志。
  - **分档汇总**：批 = 一个派单方，批内未收口量 R 降到 N/2、N/4、N/8… 时合并成一条汇总（一次跨几档也只发一条），最多 `ceil(log2 N)` 条，同批两条至少隔 `summaryCooldownMinutes`；冷却挡住时不消费档位。
  - **阈值文件**：与台账同目录的 `progress-config.json`，8 个键（`scanMinutes`/`idleMinutes`/`stallMinutes`/`inquiryCooldownMinutes`/`inquiryMaxPerSession`/`summaryCooldownMinutes`/`summaryEnabled`/`summaryListLimit`）；缺文件全默认、缺字段该字段默认，未知键或错类型整份判无效并关掉进度问询（派单与回执照常）。**不复用** `launch-options.json`——后台扫描的阈值不该有权让派单失败。
  - **状态账**：同目录 `progress-inquiry.json`，逐会话记 `lastSeq`/`lastSeqChangeAt`/探询次数/卡住标记/`settledAt`，逐批记基线 N/`maxN`/已发档位/汇总条数；原子写、内容不变不写、空账不落盘。`settledAt` 是永久抑制戳，避免已结会话被每 24 小时重问。扫描不读会话正文、不发 `steer`，三条消息一律 `queue`。
- **回执去重键正名**（`src/core.ts`、`src/outbox.ts`、`test/notify.test.ts`）：`receiptIdOf` / `writeClosedReceipt` 的混合单位形参 `headSeq` 更名为 `terminalKey`（含体内引用与注释），补 ghost / legacy 两条非权威投递路径的 `requestId` 稳定键断言。
- **测试临时根收口**（`test/helpers/tmp-root.ts` 等 10 档）：真盘用例统一收进唯一临时根，跑后 `.tmp` 零文件残留。
- **文档**：README 补进度问询配置表与只读边界；PRODUCT.md 核心哲学版入库，备份批次排除出版本控制。
- **实测读数**：`bun test` = 416 pass / 0 fail / 1672 expect / 13 files；`bun run build` → `index.js` 190,729 字节（sha256 `253849a73693f9bdfb18d3de31212cef79405778e354e4fc12459336737b4646`）；`bun run build:client` → `dist/client.js` 12,682 字节（sha256 `14f57d0fe9912ae1390eaef7e11a1792545cf0abcf31f7c76b6cf0fab07b344b`，与 0.16.0 同值）。

## 0.16.0 · 2026-12-20

**配置入口搬到插件详情页：新增客户端半边（`dist/client.js`）把 `launch-options.json` 的 8 个字段做成一张表单；持久层新增 `workspace`/`folder` 与位置默认值合并；旧 HTML 面板整族移除**

- **成因**：0.14 起配置入口是宿主自渲染的 HTML 页（`GET /session-create/panel`），只能改 `preset` 一个字段；用户要的是「点进插件里就能看到、把新会话的各种参数都选一遍」。而「配置默认位置」这件事在旧实现里根本做不到：`validate()` 在 `mergeLaunchConfig()` 之前就判「`folder`/`workspace` 双空即抛」，配置里就算写了位置也轮不到它生效。
- **改动**：`src/config.ts` 的 `LaunchConfig` 6→8（新增 `workspace`/`folder`），`DEFAULT_LAUNCH_CONFIG`、模板 JSON 与模板注释同批改；两个新字段走 `validateOptionalString`（缺省空串、写了必须是字符串），所以老用户的 6 键配置照旧可读、不会因为缺字段 fail-closed；导出 `validateLaunchConfig` 供写盘复用同一套字段口径。`src/core.ts`：`SessionOptions` 加两个位置字段；`validate()` 只保留「两个都给 → `two-placements`」，把「两个都没给 → `no-placement`」搬到 `createSessionIn` 的配置合并之后、`resolvePlacement` 之前（错误码与文案逐字不变）；`mergeLaunchConfig` 补两个合并位，定序表达成一条规则——显式参数 > 配置 `workspace` > 配置 `folder`。`src/panel.ts` 重写：快照扩成 `fields`(9 行：8 可改 + 只读 `title`)、`candidates`(preset / permission / workspace / model / effort 五组)、逐字段 `sources`(`host`/`fallback`) 与 `failures`；`rewritePreset` 泛化成 `rewriteFields`（逐字段找唯一命中行只换值，找不到就整份重排并回 `reordered: true`）；`handleWrite` 从「只收 `{preset}`」改成「收 8 字段可选子集」，六类非法值（未知字段、错类型、未知 `preset`、未知 `workspace`、`deadlineMinutes` 非正有限数、`folder` 不是已存在目录）一律 400 且一个字节都不写；旧 HTML 页整族（`renderOptions`/`renderRow`/`renderPage`/`escapeHtml`/`handlePage`/`PANEL_PAGE_ROUTE` 与 `/session-create/panel` 路由）删除。新增 `client/{types,config-form,index}.ts`：客户端只做渲染层，`GET` 拉快照、保存时一次 `POST` 脏字段，注册进 `plugins.bundle.config`（key = 裸包名）与 `plugins.row.config`（key = `<包名>#<行 id>`）两个槽位，`summary` 视图返回 `null`；宿主没有 slots / 该槽位 / `__ModuleLoader__` 时整块静默跳过。新增 `scripts/build-client.mjs`（`bun build --format=cjs` → 守卫 banner（含 `module`/`exports` 注入）→ 5 条结构断言 → `dist/client.js`），`package.json` 加 `exports["./client"]`、`dsh.client`、`files` 与 `build:client` 脚本，版本 0.15.0 → 0.16.0。
- **边界**：候选一律来自宿主服务，拿不到就回落并在快照里如实标 `fallback`——model/effort 退成自由文本（绝不渲染空下拉），workspace 只留「未分组」（第 0 项，`value: ''`），permission 退成 `danger-full-access`，preset 退成随包五档。`title` 不进配置（工具 schema 里它是 required，给全局默认要么恒被覆盖、要么静默改掉每单标题），表单里只作只读行并写明原因。旧 6 键配置升级后不主动回写 `workspace`/`folder`：首次经表单保存任一字段时走「整份重排」路径（会丢注释，响应里 `reordered: true` 明示）。`/session-create/panel` 已移除，配置入口只有插件详情页一处。
- **实测读数**：`bun test` = 359 pass / 0 fail / 1530 expect / 11 files（基线 `dc1c7f5` 338 pass / 1407 expect / 10 files，净增 21 例、新增 1 个测试档）；`bun run build:client`（bun 1.3.13）→ `dist/client.js` 12,682 字节，sha256 `14f57d0fe9912ae1390eaef7e11a1792545cf0abcf31f7c76b6cf0fab07b344b`（连跑两次同值）；`bun run build` → `index.js` 167,727 字节，sha256 `db8501ccc50bdf50f36c70cda2a1918c3aeca8b1b80ea6b549a4240795ee07d6`。
- **已知残留**：① 真机 GUI（插件详情页真的渲染出表单并保存成功）未取证——本单不重启宿主，替代证据是产物在假 `__ModuleLoader__` 下真执行并导出三键、双槽注册键断言、`summary` 返回 null、三面降级不抛，以及路由/落盘/400 面的用例全绿。② `modelController.catalog()` 与 `permissionPresets.names` 在现网宿主上的实返读数未取（只能从运行中的宿主读），结构与可调用性从 asar 内正本与既有运行态代码读到。③ 客户端外部依赖 `@deepseek-ai/dsh-client-ui-primitives` 由宿主 `require` 供给；宿主缺这个包时会在 factory 执行期抛错，这是本单唯一没做守卫的降级面（design D-8 只覆盖 `__ModuleLoader__` 缺失）。

## 0.15.0 · 2026-12-17

**异常结束的回执必达：非正常收尾（aborted / interrupted / error / blocked / max-tokens）当场记一条结局账，投一条 `[DISPATCH ENDED: <kind>]`**

- **成因**：0.14 的回执只在「`completed` 且末条带终态标记」时投；非正常收尾落到 `capture` 的记废分支，账上记一条 `abandoned / not-completed` 就结束了——派活方一条消息都收不到，活停了没人知道，要等下一轮才发现。异常收尾没有正文可判（没有终态标记、可能连正文都没有），它的结论就是宿主 `turn/end` 直报的 `reason`，所以判定不能走「读正文找标记」那条路。
- **改动**：`src/core.ts` 的 `handle()` 异常分支不再交给 `capture` 记废：取 `endTime = now()` → `clipEndingKind(reason)` 定 kind → `captureEnding()` 记一条结局账（`receiptId = sessionId@endTime`、`headSeq = endTime`、`ending`、`reason`、`turn`、`mark: ''`）→ 在同一个 `serialize` lane 里 `deliver(..., ending)` 投出。结局回执不套「终态已读免推」那道门（被读过的那段正文不是结论），也不等静默窗口。`src/outbox.ts` 的 `ReceiptEntry` 新增 `ending?`（`turn?` / `reason?` 是既有可选字段，本版沿用不改），`mark` 允许空串。`src/index.ts` 的 `create_session` 描述、插件入口注释同批改。回执正文由 `receiptText` 的 `ending` 分支生成：首行 `[Dispatch receipt · <title>] [DISPATCH ENDED: <kind>] · session … · ended …`，第二句写明「这次没做完、没有任何终态标记算数」，再按需带一行 `last output (may be partial)`（那一行本身是终态标记时不带），末句给下一步（`blocked` 与其余 kind 各一句）。
- **边界**：结局账先写盘再投；写盘失败（宿主正在关停等）时跳过盘上幂等、照样投一次，重复由进程内 `endingSent`（按 receiptId）挡——跨进程不保证，重启会丢这一条，但不会再造出第二条。结局投出成功时两条都投（异常结局，以及之后若真有完成回执）；结局投失败留账时，后续完成回执按「同一单以最后一条为准」把它顶成 `superseded`，派活方拿到的是更新的完成结论。`[DISPATCH ENDED: <kind>]` 只是通知，不拦续投；`DISPATCH BLOCKED` 这类人工终态标记仍走 0.14 的完成路径。收口点统一走 `closeReceiptOfTurn`（按 `endTime` 在盘上定位这一轮的 pending 账、再按它的 `receiptId` 收），不带 `only` 的 `closeOutbox` 会把同会话后来的 pending 账一并标成 `delivered`。**回执量会上升**：每次异常收尾一条，宿主关停后重启时派活方会一次收到 N 条结局通报——这是需求要的行为（「停住也是结局」），不是噪声故障。只改本仓；`README.md` 的回执小节（「派完自动回执」）已同批改到本版口径——`README.md:225`「异常收尾另投结局回执」与 `README.md:227`「正常收尾无标记一律不投」由 LEAD 在 verify 前改写（`git diff README.md` 4+/2−），两条与本节同口径。
- **实测读数**：`bun test` = 338 pass / 0 fail / 10 files（基线归档树 HEAD 327 pass / 10 files，净增 11 例；只跑 `test/notify.test.ts` 时两个「构建产物」用例红是既有顺序耦合，父提交的导出树同样 2 红）；`bun run build`（bun 1.3.13）重建 `index.js` 160.43 KB（160,429 字节，sha256 `e8b845e29b689acd7146e47dc908494efda4812d8143e798c71bbe51c8fae265`）。
- **已知残留**：① 关停瞬间进程被杀在写账之前，这一条结局永久丢失（台账没有收口时刻，无从重建）；`captureEnding` 的 `await` 只把窗口压到「一次 outbox 原子写」以内，不能归零。② 同一会话同一毫秒两次异常结局，`receiptId` 相同，第二条只累加 `attempts` 不新增；单机单会话同毫秒两次 `turn/end` 概率极低且内容等价。③ `notifiedAt` 不写，「派活到结局」的短时长不混进 deadline 样本；代价是 `trimLedger` 会把这条已投结局的行仍当作欠账，补记一条 `record-gone` 收口账——只多一条账，不影响投递、不重投。④ `DSH_SESSION_CREATE_OUTBOX_DISABLE=1` 时结局回执只在本进程内投，不跨重启（与完成回执既有语义一致）。⑤ 非权威 ghost 目标（Bot 轮换中）与完成同口径：只投一次给旧会话、账仍 `pending` 记债。⑥ `blocked` 可能是暂时的：宿主用 `blocked` 表示停在等审批，批下来可能自己接着跑并再来一条完成回执，两条都是真实结局，正文的 blocked 专用句已提示「别急着重派」。⑦ 认不出的 reason 原样写进正文（`[DISPATCH ENDED: <新取值>]` + 一句「本插件不认识它」）：宁可原样透出，也不把它吞成成功。⑧ 收口走 `closeReceiptOfTurn`：读盘定位与收口是两步、不共用一把锁——并发窗口下读不到这张账时兜成按 `endTime` 现算的 id（对完成账必不命中），结果是这一轮不会被误收口、下次 `reconcile` 可能重投一次（at-least-once，不是 at-most-once）；进程内 `endingSent` 只增不清，随进程退出归零。

## 0.14.0 · 2026-12-16

**preset 从固定配置变成判据结果：缺省改 `auto`（跟随宿主当前默认档）、新增单次参数 `requires` 做建会话前的能力面校验与回执 `presetNote`，并给 `launch-options.json` 的 `preset` 默认值加了设置面板**

- **成因**：`preset` 原先是「生成 `launch-options.json` 那一刻读一次宿主默认档，此后照着文件原样下发」的固定配置，与这一单要干什么无关。要动 DSH 本身（插件、宿主、preset、技能正文、客户端）的卡被派进 `standard`，拿不到 `cordis` 那套 `cordis_inspect` / `plugin-manager` / `plugin-market`；反过来把 `cordis` 写成默认也没有普适性。另一处缺口在事前：这一档到底装没装这单要用的工具，建会话前没有任何检查，档选错只能等被派会话跑到一半才发现工具不存在。判据（要不要动 DSH 本身）只有派单方读得到卡，插件看不到卡面，所以判据进工具描述、配置只留默认。
- **改动**：`src/config.ts` 的 `DEFAULT_LAUNCH_CONFIG.preset` 由 `"standard"` 改为 `PRESET_DEFAULT_MARK = 'auto'`；模板生成不再取 `agentPresets.defaultId`，`preset` 初值恒写 `"auto"`（`hostInitialConfig` 同理，只回落其余字段），其余字段初值口径不变；新增特殊值 `default`：不读宿主默认档，直接按 `standard` 落座（宿主 `create` 的 `agentPreset` 必须带一个值，插件不把 `undefined` 丢给宿主），`presetNote` 注明「未传 preset，宿主自决，落座 standard」。`src/core.ts` 的 `mergeLaunchConfig` 改为 `auto` 不注入固定档、并回 `presetSource` 标明依据，`default` 落座 `standard`；`createSessionIn` 在 `effectivePreset` 定下后、权限应用前用目标档的声明清单核对 `requires`，缺能力 / 标签写错 / 声明面读不出分别整单失败、不建会话；回执新增 `presetNote`，写明档落自哪条依据（显式传入 / `launch-options.json` 默认档 / `auto` 取宿主默认或兜底 `standard` / 未传而宿主自决），agy 会话 preset 守门覆盖时追加覆盖来源。新增 `src/preset-surface.ts`（能力标签 → 插件模块的静态映射、`readDocument` 读声明清单、包名按前缀命中）。`src/index.ts` 的 `create_session` 参数表加 `requires`，工具描述加「要不要动 DSH 本身 → `cordis` / `standard`」判据段与 `requires` 用法。新增 `src/panel.ts`：宿主有 `webServer` 时注册 `/session-create/panel`（自包含 HTML 单列表单）与 `/session-create/launch-options`（GET 读 `{ current, template, presets, source }`；POST 只收 `{ preset }`，临时文件 + rename 改写 `launch-options.json` 的那一个字段，其余字段与整行注释原样保留，非法值或坏 body 回 400 且不写盘）。`README.md` 的 `preset` 参数行、模板说明段、字段表 `preset` 行同批改，并补 `requires` 行、「agent 预设与能力面」一节、`presetNote` 说明与「设置面板」一节。
- **边界**：`launch-options.json` 的结构与其余字段语义不动——老配置把 `preset` 写死成某个档名时行为与改动前等价（照旧按文件下发），写 `auto` 才在每单派送那一刻跟随宿主默认。权限档逻辑（`RESTRICTIVE_PERMISSIONS` / `applyDenyOnly`）一字未动。`requires` 只对单次派单生效，不写进 `launch-options.json`。能力面判的是**预设的声明清单**（`readDocument` 回来的插件行），不是新会话启动后的真实工具表——建会话之前没有第二套工具面可查，所以它判的是「这一档声明装了什么」，不是「跑起来一定调得通」。MCP 工具由 profile 层提供、不进任何内置档的声明，写进 `requires` 一律判缺失，报错给出去掉该项的出路。面板只在宿主装了 `webServer` 时注册，没装时整块静默跳过，不影响插件其余部分。
- **实测读数**：`bun test` = 326 pass / 0 fail / 1321 expect() calls / 326 tests across 10 files（基线 295 pass / 1194 expect / 8 files，净增 31 例）；`bun run build`（bun 1.3.13）重建 `index.js` 153,603 字节（sha256 `9ad1ee81aaf4ade89f9ad48f486c732fd79eb98a45dd42654aec20763009dba5`）。行为验证：真实打包产物 + 真实五份档位声明文本，走 `apply()` 注册的 `create_session` 正路 8 场景全过——`standard`/`cordis` 各带八项能力要求建会话成功（`agentPreset` 分别为 standard/cordis）、`auto` 取宿主默认档 cordis、`default` 落 standard、`chat` 同要求被拒（八项全缺，报错列出该档六个声明模块）、`cordis`+`document` 被拒、`standard`+`mcp__context7__query-docs` 被拒（MCP 专段）、未知标签被拒，四条拒绝路径 `create` 零调用；首次生成的 `launch-options.json` 模板 `preset` 初值 `"auto"`。tsc：本仓基线本就不可用（`baseUrl` 已被 TS 7 移除、无 node_modules），用 profile 的 `@types` 单编 `src` 仅既有 `AbortSignal.timeout` 处 9 条报错，本次新增代码零报错。宿主内热加载未做（需重启宿主，属红线），重启后验证步骤见 change 的 `tasks.md`「未验证项」。

## 0.13.2 · 2026-12-12

**回执不再重复投递：投递链串行化（同一张回执在派活会话里出现两次）**

- **成因**：`reconcile()` 没有单飞，两条重叠的 pass 都会在成功标记落盘之前读到同一条 pending 账，于是各投一次 `controller.prompt`。宿主只按调用方给的 `requestId` 去重（`dsh-api-session-controller` 的 `hasPromptRequest`，`rpcId` 就是 `request.requestId`），而每次尝试都是新的 `randomUUID()`，挡不住第二次。能起第二个 pass 的入口：`armRetry` 的回调一开始就清空 `retryHandle`，pass 执行期间的任何 `armFromOutbox()` 都能再排一个定时器，过期 deadline watch 让这个间隔恒为 1 ms；`handle` 的静默窗口回调又直接调 `deliver`，与 reconcile 之间没有任何互斥。盘上实证（2026-12-12 派活会话 `session-d171b83c-…` 的账本）：11:49:19.136 与 .685 两条逐字相同的 deadline、.695 与 .706 两条逐字相同的 receipt，四个 rpcId 各不相同；outbox 该单只有一条 `delivered / attempts 0`。探针复现：并发两次 `reconcile()` → 两次 prompt、outbox 终态 `delivered / attempts 0`，与现场指纹逐项一致。
- **改动**：`src/core.ts` 的 `createDispatchNotifier` 内新增 `lane` 与 `serialize(task)`（单链 promise 队列）；原 `reconcile` 改名为 `reconcileOnce`，对外 `reconcile()` 走 `serialize`；`handle` 的静默窗口回调改为在同一 lane 内执行 `deliver` + 必要的 `armFromOutbox`。串行而非「在跑就早退」：早退会丢掉「这一轮跑完还有人要跑」的事实。不写「预写占位」、不改 `requestId` 生成策略（用 receiptId 做稳定键会让真实失败后的重试被自己的幂等键吃掉）。`test/notify.test.ts` 补两例回归（并发 `reconcile()`、静默窗口与 `reconcile()` 同时启动，均把 prompt 压 30 ms 强制重叠）。`index.js` 由 `bun run build` 重建，不手改产物。
- **实测读数**：`bun test` = 295 pass / 0 fail / 1194 expect() calls / 295 tests across 8 files（基线 293 pass，本版净增 2 例；构建前后各跑一次均全绿）；`bun run build`（bun 1.3.13）重建 `index.js` 126.35 KB（126,354 字节，sha256 `c81ea10e2c27d983762f24840054b0ca1c9a29716c3d3417be40640b7f958d52`），产物内 `serialize` 命中 3、`reconcileOnce` 命中 2。
- **已知残留**：崩溃窗口（prompt 已入队、进程在写成功标记前退出）重启后仍可能重投一次——宿主去重键由调用方生成，插件侧无法在跨进程范围去重；本版只消除进程内重叠窗口。

## 0.13.1 · 2026-12-05

**派单回执的目标按 Bot 身份解析：权威才结清，非权威目标记 delivered-to-ghost 继续重试**

- **成因**：回执按派单那一刻记下的 `dispatcherSessionId` 投；Bot 的会话会随 part 轮换换 id，旧段在盘上仍存活、仍报 idle，`resolveQuietly` 仍成功 ⇒ 回执投进没人读的旧会话、账上记 `delivered`，兜底 watch 同时被 `superseded` 关掉。盘上实证（2026-12-05 实读 HEAD 405677f）：`dispatched-sessions.jsonl` 第 67 行 `session-6a903cfc-c9fc-4714-a900-4888e1ac2ac8` 的 `dispatcherSessionId=session-1b5e704e-897e-4520-89f4-50f40d05ac86` 只出现在开发 Bot 的 `segments[50]`，不等于任何 Bot 的当前 `sessionId`——所以单靠投递期反查修不掉它，必须在派单期把 Bot 身份记下来。
- **改动**：`src/outbox.ts` 的 `ReceiptEntry` 增 `dispatcherBotId` / `deliveredTo` / `ghostDeliveredAt`（`ReceiptStatus` 三值不动；结清 patch 用新类型 `ReceiptClosePatch`）。`src/core.ts`：`DispatchRecord` 增 `dispatcherBotId?`；新增 `readBotState`（读不到/坏 JSON/形状不对一律 `undefined`，绝不抛）、`resolveBotOfSession`（当前 `sessionId` 优先，其次 `segments[]` 唯一命中）、`resolveDispatcherTarget`（`dispatcherBotId` → 反查当前会话 → 反查历史段 → 台账 id 四层）；`createSessionIn` 派单期反查一次并写进台账行与 deadline 条目；`deliver` 只在目标恰等于该 Bot 此刻的 `sessionId` 时 `markNotified` + `delivered`（结清 patch 带 `deliveredTo`、`dispatcherBotId`；目标与台账 id 不同时多一条 re-addressed 日志），非权威且 Bot 已知时只投一次并记 `deliveredTo` + `ghostDeliveredAt`（账仍 `pending`、不写 `notifiedAt`），同一 ghost 目标不重复投；`returnTo` 兜底命中的是 Bot 当前会话，同享权威判定；`checkDeadline` 走同一解析，非权威不投、按 `RECEIPT_MAX_ATTEMPTS` 计次，超限以 `abandoned / dispatcher-gone` 关账；`resolveReturnTo` 命中 Bot 时返回 `botId`。`index.js` 由 `bun run build` 重建，不手改产物。
- **实测读数**（由 scripts/doc-stats.py 于 2026-12-12 生成）：`bun test` = 293 pass / 0 fail / 1185 expect() calls / 293 tests across 8 files；`bun run build`（bun 1.3.13）重建 `index.js` 126.05 KB（126,053 字节，sha256 `e06b1d2a15af176fc15210d524e37292bc8251bd09c0a6120e716743800eb1bf`），产物内 `[NEEDS USER]` 命中 1，`setInterval(` 命中 0。
- **定向跑注意**：基线 278 pass，本版新增 15 例（`test/receipt-target.test.ts` 单跑 15 pass / 0 fail / 79 expect() calls）。只跑 `test/notify.test.ts test/outbox.test.ts` 时两个「构建产物」用例会红（报 `this harness has no agentPresets.list, so \`preset\` could not be checked.`），已用父提交 405677f 的导出树以同一命令复现同样 2 红（84 pass / 2 fail）——属既有测试顺序耦合，与本版改动无关；全量 `bun test` 全绿。
- **已知残留**：本卡之前写的台账行没有 `dispatcherBotId`，只能靠投递期反查（当前会话或 `segments` 唯一命中）；反查不命中时按今天的行为投台账 id 并 `delivered`。存量已记成 `delivered` 的 ghost 账不回补（运行态账只读，投出去的结论无法撤回）。

## 0.13.0 · 2026-12-02

**回执账配对补全（记废）与两本账修剪：有出必有回，有借必有贷**

- **成因**：两本账都在无界膨胀——派送台账是追加式 JSONL（读时按 sessionId 去重），每次 markRead / markNotified 都整条重记，规划时实测 2584 行 / 1005 会话（验收日 2026-12-02 复测已 2609 行 / 1020 会话）；回执账虽按 24h 收口保留，但没有总量上限。更硬的一处是配对缺口：`turn/end` 非正常收尾（aborted / error / interrupted / blocked / max-tokens）与「completed 但末条无终态标记」两种情形原先直接 early-return，不记任何回执账条目，派送行的回执对账无从查起。
- **改动**：`src/outbox.ts` 新增 `RECEIPT_OUTBOX_MAX = 100`，`pruneEntries` 在既有 24h 保留之后按 closedAt 升序丢收口条目至 ≤100（pending 绝不丢）；`ReceiptAbandonReason` 扩 `'no-mark' | 'not-completed'`。`src/core.ts` 新增 `LEDGER_MAX_SESSIONS = 100` / `LEDGER_MIN_DEADLINE_SAMPLES = 5` 与 `trimLedger`（去重后会话数超 100 即原子重写为「最新 100 会话、每会话一条」；回执账仍引用的会话不丢；deadline 有效样本不足 5 条时补收更旧的含样本会话；读失败 fail-open），并在 `appendDispatch` 尾部触发（所有写入路径单点收口）。`capture` 去掉「无标记不入账」「非 completed 不入账」两条 early-return：非正常收尾记 `abandoned / not-completed`，completed 无标记记 `abandoned / no-mark`；自派自 / 无派活方 / 无台账记录仍维持 early-return。`test/outbox.test.ts` 补上限修剪与 pending 豁免、`test/read.test.ts` 补 trimLedger 六例、`test/notify.test.ts` 补 no-mark / not-completed / unreadable 记废。台账侧写入口另加每路径串行队列（`withLedgerLock`，与回执账 `mutateOutbox` 同法）：修剪是「读全量 → tmp+rename」，不串行的话读与改名之间落进来的追加会被整份重写吃掉；`trimLedger` 的回执账路径改走 `defaultOutboxPath`，尊重 `DSH_SESSION_CREATE_OUTBOX` 覆盖（原先写死同目录，自定义路径下引用保护会静默失效）；`capture` 在宿主给不出读正文的能力（缺 `page`／`page` 抛错）时记 `abandoned / unreadable`，`ReceiptAbandonReason` 再扩一位。`index.js` 由 `bun run build` 重建，不手改产物。**（2026-12-03 review-loop 补）台账修剪丢弃的欠回执行现在会在修剪时向回执账补写 `abandoned / record-gone` 终态条目**（`trimLedgerLocked` 的 trimmed 分支，幂等键 `sessionId@dispatchedAt`），把「台账已删、回执账无条目」的悬空回执补掉；实测（verify 探针 D：250 行台账 / maxSessions 100 → 丢 150 行、写 150 条、最终 outbox 恰 100 条、50 条永久缺失）批量补写条数超过回执账总量上限 `RECEIPT_OUTBOX_MAX=100` 时，超出部分连同被挤出的既有收口账一起按 `closedAt` 升序淘汰，那些台账行仍是悬空态。
- **已知残留**：无回执的历史派送行（回执账 0.12.0 才引入，更早的会话只有台账 `notifiedAt`、回执账里没有对应条目）**不补记废条目、随修剪静默消失**——补账谓词只认「没有 `notifiedAt`」的欠回执行（`src/core.ts:1296` 的 `!Number.isFinite(record.notifiedAt)`），恰好把这类只有 `notifiedAt` 的历史行排除在外（夹具复核：3 行台账、其中两行带 `notifiedAt`、`maxSessions=1` → 保留最新会话、不建回执账、零补账）；补账只覆盖无 `notifiedAt` 的欠回执行。但回执账总量上限是 100 条——一次性批量修剪补写超过 100 条时，超出部分会被 outbox 淘汰策略丢弃，这些台账行仍是「台账已删、回执账无条目」的悬空态。「有出必有回」从本版本起对新的 turn/end、以及**无 `notifiedAt` 的欠回执行中能进回执账的那部分**修剪补账成立。本行为随 0.13.0 首次发布生效——截至 2026-12-03，npm registry 的 `latest` 仍是 0.12.1、`git tag` 无 `v0.13.0`，故不升版，`package.json` 的 `version` 保持 `0.13.0`。
- **实测读数**：`bun test` = 278 pass / 0 fail / 1106 expect() calls / 278 tests across 7 files（2026-12-03 review-loop 补一条用例后复测；`index.js` 待 ship 阶段按当前源码重建，下面的构建读数是 0.13.0 首版构建值）；`bun run build`（bun 1.3.13）重建 `index.js` 116.29 KB（116,292 字节，sha256 `09d7443f67141a35b0a53a47b02cbe5f525730d434174f68224b177e61a84e79`）。连跑/并发负载下套件另有既有环境 flake（5s hook 超时、tmp rename EPERM），两侧树各 3 次连跑均间歇出红；本卡新增用例定向连跑 3/3 全绿。

## 0.12.1 · 2026-11-28

**文案更正：`preset` 参数说明写错预设名，`creator` 应为 `cordis`**

- **成因**：宿主内置 preset 清单是 `standard`／`minimal`／`ptc`／`cordis`（`dsh-web-app/presets/` 四个 patch 文件，2026-11-28 解包 app.asar 核实），另有 dsh-ops 插件注入的 `ops-ptc`；不存在名为 `creator` 的 preset。`src/index.ts` 的工具说明与 `README.md:47` 把第四个写成 `creator`，属笔误。
- **改动**：`src/index.ts:176` 与 `README.md:47` 的 `creator` 改为 `cordis`；`test/core.test.ts:172` 的 mock 清单为假数据、未动。`index.js` 由 `bun run build` 重建。实测：`bun test` 263 pass / 0 fail（bun 1.3.13）。
- **运行时入口**：同批次重建 `index.js`，把 agy 会话 preset 守门编进运行时产物（守门来自 commit 856ed58，此前只落在 `src/core.ts`、`index.js` 未重建，真实派单上不生效；重建后见 `index.js:519`／`index.js:733`）。

## 0.12.1 · 2026-11-27

**补 npm 包 repository 字段：让 DSH 插件市场认出本包，恢复面板的版本号与下载量显示**

- **成因**：插件市场的探测脚本 `probe-npm.mjs` 读 GitHub 仓 `package.json` 的 name、查 npm 同名包后，还要做一次防 squatting 校验——npm 包 latest 版本的 `repository` 字段必须指回同一 GitHub 仓，否则判为未发布（npm/version 写 null）。本包的 `package.json` 一直缺 `repository` 字段，npm 上 0.3.0～0.12.0 各版也无该元数据，探测核不到回指，market index 与 catalog 里本条 npm/version/download 全为空，DSH 插件面板的卡片因此只显示 star、不显示版本号与下载量。
- **改动**：仅 `package.json` 增 `"repository": { "type": "git", "url": "git+https://github.com/Gaudi-XIX/dsbot-session-create.git" }`（与 dsh-agy-cli 同格式），`version` 0.12.0 → 0.12.1；CHANGELOG 补本条。`index.js` 未重编（build 产物无变化）。插件功能逻辑零改动。
- **生效链**：市场探测按 RECHECK_DAYS=1 重查未发布判定时会重新认出本包 → 重生成 market index 与 catalog → DSH 面板下次拉到新快照才显示数字。发布当下用户看到的仍是旧卡，这是上游刷新时延，非插件故障。
- **实测读数**：`bun test` 230 pass / 0 fail / 839 expect() calls；`bun run build` 重建 `index.js` 85.98 KB，与已提交产物一致；`npm pack --dry-run` 5 文件、无本机绝对路径与凭据。

## 0.12.0 · 2026-11-21

**终态回执落盘必达：receipt outbox 记账 + 重启补投；回执标记收窄为两种**

- **成因**：「欠派活方一条回执」这件事原先只活在进程内存里——`src/core.ts:1547 createDispatchNotifier` 在 `turn/end` 时起一个 `QUIET_WINDOW_MS`（120 秒）静默窗定时器，窗口到了才 `deliver()`，待投状态存于 `pending` Map 与 `notified` Set（`:1551`／`:1552`）。静默窗没到就重启、或宿主被直接杀掉，这一单的回执就永久丢失；台账只有 `markNotified` 写的 `notifiedAt`（`:941`），没有任何字段表示「还欠着」；启动自检 `installAutoResume`（`src/autoresume.ts:325`）只读 `restart-pending.json`，不会补投。派活方唯一的自救手段是自建一次性 deadline 提醒，而提醒只解决「等太久」，不解决「回执丢了」。根因是「决定」与「记账」都在内存里，与投递路径同生共死。
- **改动**：新增 `src/outbox.ts`（19 个导出，纯数据与 IO，不含投递逻辑）——落点 `<台账目录>/receipt-outbox.json`，`DSH_SESSION_CREATE_OUTBOX` 覆盖路径、`DSH_SESSION_CREATE_OUTBOX_DISABLE=1` 关记账；`ReceiptEntry` 记 `receiptId`／`sessionId`／`headSeq`／`dispatcherSessionId`／`returnTo`／`mark`／`turn`／`reason`／`endTime`／`status`（`pending`｜`delivered`｜`abandoned`）／`attempts`／`createdAt`／`lastAttemptAt`／`deliveredAt`／`closedAt`／`abandonedReason`；去重键 `receiptId = <sessionId>@<headSeq>`，同一段终态重扫多次读到同一 seq，天然幂等；`tmp` + `rename` 原子替换；退避 `30s→60s→120s→300s→600s` 后固定 600 秒、单条上限 40 次（`RECEIPT_BACKOFF_MS`／`RECEIPT_MAX_ATTEMPTS`）、只清已关闭且超 24 小时的账（`RECEIPT_RETENTION_MS`），`pending` 不按时间清。`src/core.ts` 把 `lastAssistantText` 拆成 `lastAssistantReply`（返回 `{ text, seq }`，`seq` 取命中那条 `assistant/message` 的事件序号）加一层薄包装，导出名与全部错误串保持不变；`createDispatchNotifier` 新增 `capture()`（在 `turn/end` 分支、静默窗之前记账，崩溃窗口从「整个静默期」缩到「一次 page 读取」）、`reconcile()`（扫盘补投，同会话只保留 `headSeq` 最大的一条，旧的按 `superseded` 销账）与 `stop()`；`deliver()` 改为返回 `DeliverOutcome`（`delivered`／`closed`／`pending`），投出去或判定永久失败即双向销账；重试走 `deps.setTimer` 单槽定时器，账上没债就没有定时器；`installDispatchNotify()` 挂完监听立刻 `reconcile()`，这是唯一的补投触发点；账读不出写不进只记一行日志（fail-open）。教学侧收窄为两种标记（`src/core.ts:48` 与 `src/index.ts:52`），解析侧 `TERMINAL_MARKS`／`terminalMarkOf` 一字未动，`[NEEDS USER]` 保留为 `[DISPATCH BLOCKED]` 的兼容别名。`README.md` 新增「回执落盘与重启补投（receipt outbox）」一节、标记表两行、deadline 节收窄为「过期待办提醒」、残余四条重写、启动自检锚点 `src/index.ts:303` → `:347`；`test/outbox.test.ts` 新增、`test/notify.test.ts` 扩 7 例、两份 `R1_INSTRUCTION` fixture 同步。`index.js` 由 `bun run build` 从 `src/index.ts` 重建，不手改产物。0.11.x 历史条目原样保留。
- **实测读数**（由 scripts/doc-stats.py 于 2026-11-28 生成）：`bun test` = 230 pass / 0 fail / 839 expect() calls / 230 tests across 6 files；`bun run build`（bun 1.3.13）重建 `index.js` 86.59 KB（86,590 字节，sha256 `f437c05bc123f82aaffe632ad70c61109a2d1bd1bbc520cf64769cf3cde2088b`），产物内 `[NEEDS USER]` 命中 1，`setInterval(` 命中 0。

- **派会话模型跟随宿主默认（2026-11-26 补）**：`createSessionIn` 移除「读派活方模型并钉死、读不到整单拒绝（dispatcher-model-unknown）」的逻辑——未显式传 `model` 时新会话跟随宿主全局默认模型，显式传才经 `selectModel` 钉死；旧 README 硬规则 1 随 593 行级 README 重写废止。`TERMINAL_MARK_INSTRUCTION` 缩短为一句精简版（禁弹窗＋末行只写标记两种），改名失败不再阻断建会话。实测：`bun test` 230 pass / 0 fail / 839 expect() calls（bun 1.3.13）。

## 0.11.4 · 2026-11-20

**文案更正：session_message 的 idle 续投不再以终态标记或台账在途为门——idle 一律可续投**

- **成因**：`src/index.ts` 的 `MESSAGE_DESCRIPTION`、`src/core.ts` 的 `messageSessionIn` 注释、`README.md` 的工具要点／硬规则第 3 条／`session_message` 节／失败表，以及 `package.json` 的 `description`，仍写 0.9.0 的「idle 看末尾终态标记 + 台账在途决定 queue 续投或拒投」口径；0.10.0 已解除这道硬拦截，现行 `src/core.ts:1226-1231` 只看宿主状态：`idle` 一律 `mode: 'queue'`，无终态标记门、无台账门。终态标记只表示这一轮要向派活方回一条特定消息，不构成「会话已关闭、不能再续投」的判据。照旧文案调用会误判拒投，也违背「保持插件是纯粹的桥」这条原则。
- **改动**：`src/index.ts` 的 `MESSAGE_DESCRIPTION` 重写为 running→steer、idle→queue 一律可续投，写明终态标记只管回执；`src/core.ts` 注释同步；`README.md` 三处说明改写、失败表删掉已不存在的 `session-idle` 拒投行，标题下新增 ≤140 字精简版（101 字），新增 `ABOUT.txt` 作第二正本；`test/core.test.ts` 的 describe 标题与注释同步（断言未动）；`package.json` 版本 `0.11.3` → `0.11.4`、`description` 去掉过时的 "no terminal mark" 短语。`index.js` 由 `bun run build` 从 `src/index.ts` 重建，不手改产物。0.10.0 之前的历史条目原样保留。
- **实测读数**：`bun test` = 214 pass / 0 fail / 774 expect() calls / 214 tests across 5 files [1294.00ms，退出码 0]；`bun run build`（bun 1.3.13）重建 `index.js` 75.37 KB（75,368 字节，sha256 `da00d80a03d9fcdf82ac4ca86f9721092eedad6e8413918aa2eac860760cbf25`），产物内 session_message 的终态标记门命中 0，回执门保留 1 处（`index.js:951`，合法）。

## 0.11.3 · 2026-11-20

**文案修复：两处派单提示不再教 `after_seconds` 与 `schedule_delete`，改为真实可调通的 rrule 两行 + `schedule_edit` 删除形态**

- **成因**：`src/index.ts:53`（`CREATE_DESCRIPTION` 末条）与 `:220`（`deadlineNote`）教了本机并不存在的调度调用——`schedule_create` 没有 `after_seconds` 参数（只有 `rrule` / `prompt` / `target` / `title`），也不存在 `schedule_delete` 这个工具（删除走 `schedule_edit(action="delete", id=…)`）。派活方照现文案调，第一次调用就因参数不存在而失败，而这条一次性 deadline 正是「回执永远不来」时唯一的兜底，文案指错等于兜底链条在最关键的一步断掉。算法没错，错的是说明书。
- **改动**：`src/index.ts:53` / `:209` / `:220` 三处同步为真实形态——`rrule` 传两行（首行 `DTSTART;TZID=<IANA 时区>:<YYYYMMDDTHHMMSS>` 取当前本地时间加插件给出的分钟数，次行 `RRULE:FREQ=DAILY;COUNT=1`），删除用 `schedule_edit(action="delete", id=<task id>)`；「一次性、绝不周期巡检」「终态回执到达即删」「数值取自本工具返回」「`standard`/`ptc` 挂载、`minimal` 没有」四条原意逐条保留。`README.md:173` / `:175` 同口径改写（`:182` 只提工具名，复核后不改）；`test/notify.test.ts:880` 测试名与 `:893-903` 断言随新文案改写，并补 `expect(text).not.toContain('after_seconds')` 负向断言。`suggestDeadlineSeconds` 算法、台账读写、回执门一字未动；本文件历史条目里的旧串原样保留（历史记录，不是现役说明书）。
- **实测读数**：`bun test` = 214 pass / 0 fail / 774 expect() calls / 214 tests across 5 files [578.00ms，退出码 0]；`bun run build`（bun 1.3.13）重建 `index.js` 75.62 KB（75,623 字节，sha256 `bcd88ebddab5e62b5d91933af6ce5ce01a2804545e086793a6e06a11a5c80388`），产物内 `after_seconds` 与 `schedule_delete` 命中数均为 0，`RRULE:FREQ=DAILY;COUNT=1` 命中 2。
- **文档同步**：`README.md` 的「一次性 deadline 兜底」节两条改为 rrule 两行 + `schedule_edit(action="delete", id=<task id>)`；`package.json` 版本 `0.11.2` → `0.11.3`。

## 0.11.2 · 2026-11-17

**回执投递优化：派活方若在等待期已读过终态（lastReadSeq >= headSeq），跳过重复回执并记 notifiedAt**

- **成因**：派活方在子会话运行或收工等待期间若手动调用 `read_session_transcript` 读回了终态结论，后续完成回执（`deliver`）仍会往派活方队列塞入旁路回执，导致下一轮次派活方重复接收已读结论（双重事故）。
- **改动**：`src/core.ts:deliver` 在核验终态标记后新增 seq 比对；若 `typeof record.lastReadSeq === 'number'` 且 `record.lastReadSeq >= targetHeadSeq`，则向内存集合置 `notified.add(sessionId)` 并追加台账 `markNotified`，抑制重复 prompt 投递并打印日志。`test/notify.test.ts` 补齐已读免推与未读正常投递两条单元测试。
- **实测读数**：`bun test` = 214 pass / 0 fail / 771 expect() calls across 5 files [退出码 0]；`bun run build` 重建 `index.js` 75.22 KB（sha256 `936e8f3579a011ce612b890f701790b9fb7a66d1d77d13bc390edae05b2dcba8`）。
- **文档同步（发布前补正）**：`README.md` 的「派完自动回执」节补「派活方已读过终态就不再重投」的机制说明（`lastReadSeq >= headSeq` 即跳过本次回执并记 `notifiedAt`）；「开发」节 `bun test` 示例数由 190 更正为 214。`package.json` 的 `description`（四工具定位）与 `keywords` 复核后与现役能力一致，未改。
- **合并项（外派禁弹窗提示 + 跨 Bot 显式回执去向规则 + 文档）**：`TERMINAL_MARK_INSTRUCTION` 开头新增「严禁调用任何向用户弹出交互卡片或等待输入的工具」一句，并在「这一行只写标记本身」前补「若需拍板，在正文写明理由与选项，末行打 [NEEDS USER]」；`test/core.test.ts:329` 与 `test/plugin.test.ts:134` 两份 `R1_INSTRUCTION` 副本同步，`index.js:22` 重建后逐字一致。规则层并入 `AGENTS.md:23`／`:27` 两条现有条目（只写能力位，不钉工具名，不新增硬判据条目），工具名与参数名落工作区文档 `docs/ops-message-bot-reply-to-and-no-popup.md`（不在本包内）；`README.md`「派完自动回执」节补「提示词层提醒、非硬拦截，模型可以不遵守」。

## 0.11.1 · 2026-11-16

**文档补正：README 的 `workspace` 落位说明与 `preset` 缺省兜底说明与实现对齐；README 行尾恢复 LF**

- **成因**：0.11.0 把 `resolvePlacement` 的 `workspace` 分支由 `{ workspaceId: id }` 收敛为 `{ cwd: found.path }`、新增 `preset` 缺省兜底 `standard`（均为行为变更），README 仍按旧实现写「会话挂在那个工作区下，会出现在用户的对应项目里」、`preset` 行未提缺省兜底。0.11.0 的 CHANGELOG 已把两处列为已知遗留；2026-11-15 外部用户 `Cppbq` 在 `Gaudi-XIX/dsbot-session-create#1` 报告落位漂移同一现象（新会话不进工作区分组、`~/.dsh/storages/workspace.json` 的 `sessionIds` 不变），该 issue 已回复并关闭。另：补正落位说明的提交 `2d0882d` 把 `README.md` 行尾由 LF 误翻为 CRLF（279 行全量 CR），本单一并恢复。
- **改动**：① `README.md:51` 的 `workspace` 一条改为「会话使用目标工作区路径进行解析（按工作区标识），解析后与 folder 一样创建未分组（二等）会话，不加入任何 DSH 工作区项目列表」（`2d0882d`）；② `README.md:43` 的 `preset` 行补「不传时兜底 `standard`（`src/core.ts:620`）」；③ `README.md` 行尾 CRLF→LF 恢复（与仓库其余文件一致；本仓无 `.gitattributes`、无 autocrlf 设置）。仅文档，无源码、无行为改动。
- **边界**：`src/` 与 `index.js` 逐字未动（重建后 `index.js` sha256 `2359443ea977486ea64570aed2a5137da80b7c38a6e66f5254d5acc1f1717c5b`，与 0.11.0 一致，CR 计数 0）；`package.json` 只改 `version`。
- **测试实测读数**（2026-11-16 东八区，本地独立复跑）：`bun test` = 212 pass / 0 fail / 766 expect() calls / 212 tests across 5 files [502.00ms，退出码 0]；`bun run build`（bun 1.3.13）重建 `index.js` 与 0.11.0 逐字一致；`npm pack --dry-run` 载荷 5 文件（`CHANGELOG.md`/`README.md`/`index.js`/`package.json`/`cordis.patch.yml`）；本文件自身在包内，体积与 shasum 随内容变化，以发布前实跑读数为准。
- **已知遗留（本单未改）**：`test/core.test.ts:380`（仍写 `workspaceId` 落位）与 `:496`（仍写 create 不带 `agentPreset`）两条测试名仍写旧行为；`:401` 那条描述的是报错路径，与现行行为不冲突。三条断言均已对齐。

## 0.11.0 · 2026-11-15

**行为变更：不传 `preset` 时兜底 `standard`；`workspace` 落位由 `workspaceId` 收敛为物理路径 `cwd`，新会话一律进未分组**

- **成因**：两处都来自 2026-11-15 pocket client 收口。① 宿主全局默认预设 `ops-ptc` 拦截直接工具调用并强制 `run_code`，而 `dsh-agy-cli` 只暴露直接工具、没注册 `run_code`；调用方不显式传 `preset` 时 `create` 不带 `agentPreset`，子会话继承全局默认后工具塌缩死锁。兜底 `standard` 是根治，不是绕开。② `resolvePlacement` 的 `workspace` 分支原返回 `{ workspaceId: id }`，会话挂进对应 DSH 工作区、出现在用户项目里，主会话列表膨胀并触发 Pocket 预读；收敛成 `cwd` 后新会话全落未分组。
- **改动**：`src/core.ts:617` 新增 `const effectivePreset = preset ?? 'standard'`，`src/core.ts:645` 改为 `controller.create?.({ ...placement, agentPreset: effectivePreset })`；台账 `preset` 字段同步为「未显式传且兜底为 standard 时不写」。`src/core.ts:355-378` 的 `resolvePlacement` 在 workspace 分支改取 `found.path` 为 `targetPath`、校验其为非空 `string`，返回 `{ placement: { cwd: targetPath }, text: ... }`，彻底剥离 `workspaceId`；找不到、或命中项没给 path，仍抛 `workspace-unknown`。测试侧：`test/core.test.ts` 落位断言由 `workspaceId` 改为 `cwd` + `not.toHaveProperty('workspaceId')`，缺省派单断言 `agentPreset: 'standard'`；`fakeCtx` 的 `workspaceRegistry.get` / `resolveByPath` mock 补齐 `path`；`test/notify.test.ts`、`test/plugin.test.ts`、`test/read.test.ts` 的 workspace mock 与断言同步（1958bbc / e7e3462 / 06d0d31 / 163f74a）。`index.js` 是生成产物，重建后与源码一致。
- **边界**：模型钉死、权限档、回执门一~门四、终态标记、`return_to`、`session_message`、autoresume、台账追加式读写一律不动。**已知遗留（本单未改，发版定稿已如实标注）**：`README.md:49-54`「两者的区别」仍按 `workspaceId` 落位描述，`README.md:21` 仍写 `create({ cwd | workspaceId })`，`README.md:43` 的 `preset` 行未提缺省兜底；`test/core.test.ts:380`、`:401`、`:496` 三条测试名仍写旧行为，断言已对齐。这些属实现方文档与命名同步，不在发版单内。
- **测试实测读数**（2026-11-15 东八区，本地独立复跑）：`bun test` = 212 pass / 0 fail / 766 expect() calls / 212 tests across 5 files [526.00ms；改动后复跑 539.00ms，两次 TEST_EXIT=0]；`bun run build`（bun 1.3.13 bf2e2cec）重建 `index.js` 74.31 KB，sha256 `2359443ea977486ea64570aed2a5137da80b7c38a6e66f5254d5acc1f1717c5b`，与 HEAD 逐字一致、CR 计数 0；`npm pack --dry-run` 载荷 5 文件，无本机绝对路径与凭据。本包没有 `typecheck` 脚本、本机 PATH 无 `tsc`，未做静态类型检查，以 build + 全量测试替代。**未验**：真机端到端（宿主重启装载 0.11.0 后新派一单，验「未分组落位 + standard 兜底生效」）按红线不重启宿主，留作装载后首验。

**发布口径**：npm registry 此前最新为 0.6.0（2026-11-03）；本文件 0.7.0–0.10.1 六条都是本地条目、从未推到 npm。0.11.0 是 0.6.0 之后首个 npm 版本，一次带出这期间的全部代码改动。版本号按本仓库惯例升 minor（行为变更），没有选 patch 0.10.2。

## 0.10.1 · 2026-11-11

**修复：被派会话跑完写出结论、派活窗口却静默收不到回执（终态标记要求没送到被派会话）**

- **成因**：「最终答复必须写终态标记」这条契约只写在派活人可见的 `CREATE_DESCRIPTION` 里，`create_session` 投递时原样投 prompt，被派会话看不到工具说明；派活人的 prompt 没转述时它根本不知道要写标记，门四按设计压下回执。另有一个独立失效面：prompt 已写明要求、模型却把标记写在正文首行，门四只认最后一个非空行。
- **改动**：新增导出常量 `TERMINAL_MARK_INSTRUCTION` 与纯函数 `withTerminalMarkInstruction(prompt)`，投递文本改为「原 prompt 逐字作前缀 + `\n\n---\n` + 要求段」。要求段逐字点明门四口径（最后一个非空行、只写标记本身、正文开头或段落中间写不算）；`src/index.ts:52` 的工具说明补一句「插件会自动追加，派活人不必重复」。台账 `promptHead` 仍取原 prompt，`DispatchRecord` 不加字段。
- **边界**：门一~门四、`QUIET_WINDOW_MS`、`TERMINAL_MARKS`/`terminalMarkOf`、回执载荷、`return_to`、`session_message`、autoresume 一律不动；要求段只是文案层缓解，模型是否照做不在插件保证范围内。规则层（`ops-dispatch.md`、`AGENTS.md`、技能正文）未改。
- **未验**：真机端到端需宿主重启装载 0.10.1 后新派一单验「末行恰一个标记 → 回执到达 + 台账写 `notifiedAt`」；本单按红线不重启宿主，留作实现后首验。离线替代判据（投递文本逐字、`terminalMarkOf` 命中形状、`bun test` 全绿）已过。

## 0.10.0 · 2026-11-10

**减摩大版本：跨 Bot 直投回执 (return_to)、解除 idle 拦截支持继续原调研会话、回执透传完整末轮结论**

- **`create_session` 新增 `return_to` 参数**：支持由路由派单时直接指定将完成回执投递给下游 Bot（如 `return_to: "设计"` 或 `"design"`）。插件自动从 `state.json` 解析目标 Bot 活跃会话并在台账绑定 `dispatcherSessionId`，回执直投下游 Bot，消除路由二次中转损耗。
- **`session_message` 解除已完成会话的 `session-idle` 硬拦截**：当会话处于 `idle` 时，直接采用 `mode: "queue"` 追加新问题继续运行，支持多轮深入调研与连续追问，无缝继承上下文，无需强制重开新会话。
- **回执载荷透传完整结论**：废除仅保留单行首句并拼接 `read_session_transcript 取全文` 的残废回执，回执正文直接包含末轮最终答复内容（适度设置超长保护），派单方拿到回执即可直接闭环，无需二次翻查转写。

## 0.9.0 — 2026-11-06

**不兼容变更：停下的会话不再一律拒投，按末尾标记 + 台账在途分流**

- **`session_message` 对宿主直报 `idle` 的会话改成按条件续投**。三个条件同时成立才放行：① 末尾最后一条 assistant 文本里没有终态标记（`[DISPATCH DONE]` / `[NEEDS USER]` / `[DISPATCH BLOCKED]`，只认最后一个非空行开头）；② 派单台账里这条是本插件派出且还在途——`dispatchedAt` 有值、`notifiedAt` 还没写、台账读得出；③ 末条文本读得出来（`controller.page` 可用、seq 有限、page 不抛错、找得到 assistant message）。全成立 → `controller.prompt(mode: 'queue')` 把调用方原话排回这条会话接着做，不另开会话、不重灌上下文，结果与 `unreported` 一样标 `targetState: 'unreported'`。任一不成立 → 照旧抛 `session-idle` 并指向 `create_session`。动机：宿主重启掐断在途会话后，重开一支要把整段历史重灌一遍；末尾没终态标记说明这一轮是被动停下的，续投才不浪费上下文。
- **这是对旧行为的不兼容变更**：0.8.1 里 `idle` 一律 `session-idle`，调用方若靠「抛错」判断会话收口，现在末尾无标记且在途的 `idle` 会改成成功投递。有终态标记仍拒投，2026-11-01 那单事故（同一会话被补 16 轮裁决、历史涨到约 76 万 token）的防线不变。
- `running` 仍走 `mode: 'steer'`；宿主没报状态仍照投并标 `unreported`；`session-unknown` 仍拒投。`formatMessage` 的回执文案未改，续投成功时它仍只说「宿主已收下」，不冒充会话已经看过。
- **实现边界**：`lastAssistantText` 从 `installDispatchNotify` 闭包里提到模块级、与 `deliver` 共用同一份，函数体与五重 fail-closed 语义原样不动；`DispatchRecord` 没加字段；没加「只放行一次」的一次性戳；`notifiedAt` 语义没动；`deliver` 门四语义、`TERMINAL_MARKS`、`terminalMarkOf`、`blockText`、`SessionPage` 全未动。
- `MESSAGE_DESCRIPTION`（工具说明）与 `package.json` 的 description 同步改成新口径；`src/index.ts` 的 `session_message` 注册段未动。
- **尚未验证**：真机端到端（宿主重启后对在途 `idle` 会话发一条「继续」、确认续投成功且回执不断链）属实现后首验，本单未做，须重启装载后单独验。

## 0.8.1 — 2026-11-06

**行为变更：回执改传指针；终态标记只认正文末尾**

- **回执第二段由「最终答复全文（上限 2000 字符）」改为「一行结论 + 指针」**：结论取最终答复里第一个有内容的行，去掉行首 markdown 标记（`#`、`-`、`>`、`|` 等）与多余空白，截到 `CONCLUSION_LINE_CLIP`（200 字符）以内；同一行末尾附 `session <id> · read_session_transcript 取全文`。动机：0.8.0 的做法每次派单最多往派活人上下文里塞 2000 字符，省不下来。首行格式、两段结构、投递条件全部不变；第二段不会退回「只有首行」——结论行取不到时退回标记本身加指针。`[conclusion cut; N characters in all]` 提示随整段搬运一起删除。
- **终态标记判定由「全文子串扫描」改为「只认正文末尾」**：按行切后从后往前取最后一个非空行（trim 后），该行必须恰好以标记开头且标记之后只剩空白或行尾标点（`.。!！?？,，;；:：`）。正文中间引用的标记不再触发——实测样本 `session-126369fb-7b6e-47f5-a75b-fa607bc16578` 的末条正文只是引用了一句「末行恰一个 `[DISPATCH DONE]`」，旧实现据此误判为已结束。判定输入仍是不经 `clipText` 的末条 assistant 原始文本。

## 0.8.0 — 2026-11-06

**行为变更：回执带上结论**

- **回执正文由一行改为两段**：首行仍是 `[Dispatch receipt · <title>] <mark> · session <sessionId> · ended <stamp> (turn N, reason: X)`，其后换行接上**被派会话最终答复的原文**。修的是「被派会话写了终态标记、结论却到不了派活方，派活方只能自己去盘上找报告」——判定用的那条文本本来就已经读在手里，此前读完就丢。
- **首行永远原样、不参与截断**：终态标记就在首行，所以第二段再长也切不掉标记。标记判定读的仍是不经 `clipText` 的原始事件文本，未变（`clipText` 会把超长答复末尾的标记切掉，是这套判定的头号陷阱）。
- **第二段上限 `CONCLUSION_CLIP`（与 `MESSAGE_CLIP` 同值，2000 字符）**：超长只截第二段，并补一行 `[conclusion cut; N characters in all]`。取这个值是推出来的、不是顺手复用——`read_session_transcript` 对每条消息同样按 `MESSAGE_CLIP` 截，带满 2000 字符就已经覆盖了任何工具调用能取回这条消息的上限。实测三支真实审查会话的最终答复为 1543 / 1854 / 1961 字符，都不触发截断。
- **投递条件一条没动**：门一（只认正常收尾）、门二（宿主复核 `idle`）、门三（自己派的活还在跑就不算收口）、120 秒静默窗口、标记判定与 `queue` 投递方式全部照旧。
- **投递面没变**：回执仍只投给台账里的 `dispatcherSessionId`（派遣者）那一侧。插件够不着派遣者的上游——它只拿得到调用方会话 id，而「这一回合的答复自动回流给发消息的 Bot」是宿主对 `[Message from …]` 类回合的行为。结论送到派遣者之后怎么转给最初的请求方，由宿主的回合路由决定，不在本插件内。

## 0.7.0 — 2026-11-05

**三处不向后兼容的行为变更（多会话并发缺陷）**

- `read_session_transcript` 的 `sessionId` 改为**必填**：不给或给空直接报 `no-session`（`give a session id: sessionId is required and cannot be omitted.`），不再「不给就取台账里最近一条」。理由：多条派活线并存时，缺省读到的可能是别人的单，读回结论会张冠李戴。
- `list_dispatched_sessions` **默认只列本调用方自己派的单子**：拿 `exec` 里的会话 id 与台账的 `dispatcherSessionId` 比对；要看全量传 `all: true`，取不到调用方上下文时不过滤并在输出里写明。
- 台账的「已读/已通知」标记改为**追加式**：`markRead` / `markNotified` 不再「全量读入 → 内存改写 → 写临时文件 → rename 覆盖」，改为追加一条带新字段的同行记录，靠 `readLedger` 按 `sessionId` 后写覆盖先写合并。消除并发写覆盖与 `.tmp-` 孤儿文件。

## 0.6.0 — 2026-11-03

**行为变更**

- 完成回执改为**标记制**：投不投不再取决于「这一轮正常收尾」，而取决于被派会话**最终答复里写的终态标记**——`[DISPATCH DONE]`（整单完成）、`[NEEDS USER]`（需要人拍板）、`[DISPATCH BLOCKED]`（受阻停手）。判定只读该会话最后一条 `assistant` 消息的正文，大小写敏感；三个标记一个都没有就**不投**。读不到正文（`page` 缺失 / 抛错 / 超时 / 取不到 `seq` / 末条正文为空）同样不投，只记一行日志。
- 回执正文压成**一行**：`[Dispatch receipt · <title>] <mark> · session <sessionId> · ended <stamp> (turn N, reason: X)`。旧正文里「去读 transcript、无需回复」那整句删除——细节由派活方用 `read_session_transcript` 自取。门一（只认正常收尾）、门三（自己派的活还在跑就不算收口）与 120 秒静默窗口都不动，标记判定加在它们之后。
- `create_session` 的结果新增一行**一次性 deadline 建议值**：近 30 条有效台账样本（派送时刻与首次回执时刻都有）的派活时长 p95 × 1.2，线性插值、向上取整到分钟；样本不足 5 条时不出数，改说还差几条。提醒的建与删由派活方自己调 `schedule_create(after_seconds)` / `schedule_delete` 完成——插件只给数字，不写 `schedule.json`、不取 `ctx.schedule`、不新增任何轮询或常驻定时器。
- 残余四条（这一版不解决）：无标记/读不到正文时漏投是刻意的；插件不替派活方建提醒，且 `minimal` 预设没有 `schedule` 工具；派单成功到 `schedule_create` 成功之间宿主重启则既无回执也无提醒；提醒到期而宿主长期不重启不保证补投。

**文档**

- README「派完自动回执」一节重写：三个终态标记与「无标记不投」的表、一行正文、deadline 兜底（谁建谁删、`after_seconds`、收到终态回执即删、只响一次）与残余四条；删掉「想再降只能改协议，不在这一版里」那句现势句。
- README「尚未验证」补记：回执判定已挂到 `ctx.sessionController.page` 的真宿主返回形状上，该项仍未核。

## 0.5.0 — 2026-11-03

**行为变更**

- 完成回执的投递面收窄：把**假回执**（关停、重启掐断、报错、卡住）与**分段派工**（还在等自己派出去的活）挡掉，其余照旧投。
  - 实测残留（本机台账 126 单回溯）：旧口径 160 条回执 → 新口径 154 条（−3.75%，门三实际拦下 0 条）；120 单仍会收到至少一条，11 单会收到多条，最多的一单 11 条。`turn/end` 面看不出「这一单」的边界，要再降得改派单协议，不在这一版。
  - 只有正常收尾（`turn/end.reason.kind === 'completed'`）才进静默窗口；`aborted`（关停/叫停）、`interrupted`（重启掐断）、`error`、`blocked`、`max-tokens` 与认不出的取值都不投（`COMPLETED_REASON`）。取值来自 2026-11-03 全扫本机会话日志（1,740 份文件、7,851 条 `turn/end`）的统计。
  - 目标会话自己派出去的活还在跑时不投——那是分段派工，不是整单完成（`firstBusyChild`，按台账的派送链＋宿主实时状态判定）。
  - 回执正文第二句改成「正常收尾、自己派的活都停了」的写法，不再一律说「went quiet」。
- 已知边界：自己没派人、也没出错，只是这一轮干完了停下，与「整单完成」在事件面上同形，仍会投一条；由派活方按纪律决定要不要理它。

**文档**

- README「派完自动回执」一节重写。

## 0.4.0 — 2026-11-03

**行为变更**

- `permission` 的缺省档改为**一律 `danger-full-access`**：不传 `permission` 时不再现场探测宿主有没有 `auto` 档，也不再替调用方选 `auto`；结果里带 `permissionNote` 说明「`permission` 没给，开在全权限」。理由：`auto` 档下宿主 auto-review 审查每一次工具调用，而派出去的会话无人值守——审查器没按约定给出判决时，宿主直接按拒绝处理、不重试也不降级，会话卡在原地。
- 显式 `permission: 'auto'` 的行为不变：宿主名单明确没有就整单失败、不建会话（`host-missing`）；名单读不到照旧下发；下发成功后仍紧跟一步把审批策略压成 `never`。

**文档**

- README 与 `create_session` 的工具描述同步：缺省档改为全权限，原来的「三态判定」表删除。

## 0.3.0 — 2026-11-02

**行为变更**

- 启动自检的落点不再写死：改为运行时算 `DSH_AUTORESUME_STATE_DIR` > `<DSH_HOME>/bot/session-create`（`DSH_HOME` 缺省 `~/.dsh`），与派送台账同一目录。用 0.2.0 及更早版本、靠文件路径接过指针的，要跟着换落点，或设 `DSH_AUTORESUME_STATE_DIR` 指回原处；旧位置的指针不会被读，也不会被删。

**清理**

- 公开包与公开仓库里不再有写死的本机路径：源码与测试注释里的盘符路径、本机目录名全部改成描述或删掉；`tsconfig.json` 的 `typeRoots` 去掉了指向本机另一个项目的那一项。
- 新增守卫用例：扫 `src/` 下全部 `.ts`（不递归子目录），命中盘符形式的路径就判红——对应「以后不要再硬编码本机路径」这条长期要求。
- 补齐 `selectModel` 调用的类型标注：此前 `tsc --noEmit` 报 2 个错，现在 0 个；运行行为不变。

**文档**

- README 同步：启动自检的落点与 env 覆盖、类型检查怎么做、已验证的实测数字。

## 0.2.0 — 2026-11-02（已发布到 npm）

**两处不向后兼容的行为变更**

- `session_message` 从「排队投递」（`mode: 'queue'`，落在当前轮之后）改为**插队投放**（`mode: 'steer'`，插进正在跑的那一轮，下一步就读到）。
- `session_message` **拒投已经停下的会话**：宿主直报目标 `idle` 时报错 `session-idle`，什么都不发，指向 `create_session`。理由：不同轮次的活堆在同一条会话上，把历史推到 76 万 token，第二天换了更小窗口的模型就再也放不下。
- 权限档缺省从「吃宿主默认」改为「现场问宿主：有 `auto` 且能压审批策略就用 `auto`，否则退回全权限并说明」。

**新增**

- `create_session` 新增 `model` 参数，写法 `provider/model`。不写就钉死到**派活那个 Bot 自己正在用的模型**；读不到派活人的模型就整单不建（`dispatcher-model-unknown`）；写法不对也整单不建（`model-invalid`）。任何情况下都不写死模型名做兜底。
- `auto` 档在建会话后把审批策略写成 `never`（`session.append('approval/policy')`），让 reviewer 的 deny 直接终结为拒绝而不是弹一个没人应答的窗；这一步失败就归档会话并整单失败。
- 显式传 `read-only` / `workspace-write` 会被改写成 `danger-full-access`，并在结果里标出原值（`permissionOverriddenFrom`）；要放行只读探针设 `DSBOT_ALLOW_RESTRICTIVE_PERMISSION=1`。
- 台账新增字段：`preset`、`permission`、`permissionOverriddenFrom`、`approvalPolicy`；建了会话之后在权限档这一步失败的单会补写一行 `failed`（提示词投递失败不写台账，只归档并报 `prompt-failed`）。
- 结果新增 `permissionNote` / `modelNote`：任何降级或没按预期生效的保护都如实写出来。
- `session_message` 结果新增 `targetState`（`running` / `unreported`）。

**文档**

- README 重写到与当前代码一致：补上宿主启动自检、模型钉死、权限档三态判定，并订正 `session_message` 旧的「排队投递」说法；新增「已验证 / 尚未验证」一节。

## 0.1.1 — 2026-10-30

- 包名与目录改名：`dsh-session-create` → `dsbot-session-create`。
- README 补上 `session_message` 与「已在真实宿主加载」的说明。

## 0.1.0 — 2026-10-28

- 四个工具：`create_session`、`session_message`、`read_session_transcript`、`list_dispatched_sessions`。
- 派送台账、失败留痕与 fail-closed 报错（位置不成立就不建会话）。
- 派完自动回执：目标会话安静满 120 秒且宿主复核为 idle 时，把短回执投回派活人。
- 宿主启动自检投递：读接手指针唤醒指定会话，三次尝试（6s / 12s / 20s）、失败留盘、幂等只看 `written_at`。
