# dsbot-session-create

产品原则见同目录 [`PRODUCT.md`](PRODUCT.md)：动手改这个插件之前先读它。

> 给 DSH 加四个会话工具的宿主插件。放弃界面与云端中转，直接调用宿主会话控制器；派会话默认跟随宿主全局模型、全权限档，停下的会话一律续投同一条不另开。终态回执落盘必达；终态标记只管回执，不拦续投。

给 DSH 加四个工具：

- **`create_session`** —— 在指定的 DSH 工作区、或任意一个已存在的文件夹里开一个新会话，并把一段提示词投进去。开之前先把**模型**和**权限档**定下来。
- **`session_message`** —— 给**还在跑**的会话插一条消息（插队投放，它下一步就读到）；停下的会话一律把这条消息排回它自己接着做，不另开会话、不重灌上下文。
- **`read_session_transcript`** —— 按会话 id 把它说过的话和当前状态读回来。
- **`list_dispatched_sessions`** —— 看这个插件派过哪些会话、各自此刻什么状态。

它是一个 DSH 插件（dsh-plugin），宿主半边，没有客户端 bundle；只在宿主装了 `webServer` 时附带一个浏览器里打开的设置面板（改 `launch-options.json` 的 `preset` 默认值，见「设置面板」）。

三条与普通「开个会话」不同的硬规则，先看这里：

1. **模型默认跟着宿主走，也可以显式钉死**。不传 `model` 时新会话跟随 DSH 宿主全局默认（客户端顶部当前所选）；传了就在投提示词前 `selectModel` 钉死，钉死失败不阻断投递、在回执里说明。
2. **缺省权限档是全权限**。不传 `permission` 时一律开在 `danger-full-access`，并把这一条写进结果；要 `auto` 就显式传。
3. **停下的会话一律可续投**。宿主直报 `idle` 时一律用 `mode: 'queue'` 把原话排回这条会话接着做，不另开会话、不重灌上下文。终态标记只决定这一轮要不要向派活方发回执，不决定会话能不能继续——有没有标记、台账里在不在途，都不拦。

## 为什么需要它

DS Bot 的 Chief 能把活派给别的 Bot（`message_bot`），但派不进「某个项目的那个会话」。
宿主本身早就有这个能力（`ctx.sessionController.create({ cwd | workspaceId })`），只是没有对外开放成工具。

这个插件就是那层薄壳：**把宿主已有的原语开成工具**。
参考实现是 DS Bot 自己的 `src/host/roster.js`（帮 Bot 建会话时用的同一批调用）。

## 工具

```
create_session(title, prompt, workspace? | folder?, preset?, requires?, permission?, model?, effort?, team_mode?, deadlineMinutes?)
session_message(sessionId, message)
read_session_transcript(sessionId, last?)
list_dispatched_sessions(limit?, all?)
```

### `create_session`

下表「不传」的含义都是「吃宿主/内置默认」；除非 `launch-options.json` 里对应字段非空——那时的取值以配置文件为准（见「启动选项（launch-options.json）」）。工具显式参数永远压过配置文件。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `title` | 是 | 新会话的名字，显示在会话列表里 |
| `prompt` | 是 | 投进新会话的那段话（排队投放，`mode: 'queue'`） |
| `workspace` | 二选一 | 工作区 id，或它的完整文件夹路径 |
| `folder` | 二选一 | 任意一个存在的文件夹的完整路径 |
| `preset` | 否 | agent 预设，三种写法见下面「agent 预设」：`auto`（缺省）＝先读宿主当前默认档、读不到兜底 `standard`；`default`＝不读宿主默认档、直接按 `standard` 建；其余＝档名（`standard` / `minimal` / `ptc` / `cordis`，宿主认的都行）。建会话时写进 header，开跑后不能换；名字宿主不认、或该档缺 `requires` 里的能力，都整单不建（除非 `launch-options.json` 的 `preset` 非空，那时以配置为准，三义不变） |
| `requires` | 否 | 这一单必须有的能力面，数组：能力标签（`files` / `edit` / `write` / `search` / `bash` / `subagent` / `workflow` / `skill` / `web` / `document` / `cordis` / `plugins`）、包名（`@deepseek-ai/dsh-tool-fs` 这类），或该档声明里出现的名字。建会话**之前**拿目标档的声明清单比对，缺任何一项就整单失败、不建会话，报错列出缺什么、该档有什么；只对单次派单生效，不写进 `launch-options.json`。MCP 工具名（`mcp__server__tool` 形态）与 `mcp` 标签不要写进来——MCP 挂在 profile 层、不进任何内置档的声明，写了必然判缺失 |
| `permission` | 否 | 权限档，见下面「权限档」（除非 `launch-options.json` 的 `permission` 非空） |
| `model` | 否 | 写成 `provider/model`；不写就跟随宿主全局默认（不调 `selectModel`，也不会把默认钉成付费模型）（除非 `launch-options.json` 的 `model` 非空） |
| `effort` | 否 | 推理档位；只在 `model` 也显式给出时随 `selectModel` 一起透传（`reasoningEffort`），不传则沿用派活会话自己的档位；不钉模型时此参数不起作用（除非 `launch-options.json` 的 `effort` 非空） |
| `team_mode` | 否 | `true` = 建会话后、投提示词前调宿主的 agent-team 能力开团队模式；宿主没有这个能力就归档会话、整单失败（fail-closed）（不传时吃 `launch-options.json` 的 `team_mode`，它默认 `false`） |
| `deadlineMinutes` | 否 | 这单派活的 deadline watch 时长（分钟）；不传则读本地 `launch-options.json`，再不济按台账历史算，见「启动选项（launch-options.json）」与「插件自管的 deadline 兜底」 |

`workspace` 和 `folder` **必须给且只能给一个**。

两者的区别：

- `workspace` —— 会话使用目标工作区路径进行解析（按工作区标识），解析后与 folder 一样创建未分组（二等）会话，不加入任何 DSH 工作区项目列表。
- `folder` —— 会话按 `cwd` 创建，**不加入任何 DSH 工作区**，用户的项目列表保持原样。

两者是同一套宿主原语的两种落位方式，没有别的差别。

#### 模型

- **不写 model 时**：跟随 **DSH 宿主全局默认**（即用户在 DSH 客户端界面顶部当前选中的模型），免造 UI，可直接通过客户端原生界面零成本随时切换限免或廉价模型池。创建后会从新会话上回读当前默认模型，写入回执与台账。（除非 `launch-options.json` 的 `model` 非空 —— 那时以配置里的模型为准。）
- **显式写 model 时**：必须写作 provider/model，中间恰好一个斜杠（两边都要有字；格式非法抛 model-invalid）。
- **显式钉死**：显式提供 model 时，在投提示词之前调用 sessionController.selectModel 钉死到目标模型。
- **推理档位（effort / `reasoningEffort`）**：只在显式钉模型时才相关——`effort` 参数给了就用它；没给则透传**派活会话自己**的档位（从 requestHeader 读，与 `dispatcherModelRef` 同源）。不钉模型时 effort 不会被送进任何调用，避免把宿主默认悄悄改成某个具体档位。（除非 `launch-options.json` 的 `effort` 非空 —— 那时用配置里的档位。）
- **显式钉死失败容错**：建会话后若 selectModel 失败不阻断投提示词，在回显中携带 modelNote 提示说明。

#### agent 预设与能力面（`requires`）

档位不再是从配置里读死再原样下发。插件不替派单方判定选哪一档：`create_session` 的工具描述里会动态列出这个宿主此刻可用的各档（id、名称、说明——取自宿主 `agentPresets.list()`），损坏的档会被剔除，由派单方按卡自行挑一个显式传 `preset`。缺省或 `auto`＝不预设固定档、取当前宿主默认档。

`preset` 三种写法（`launch-options.json` 的 `preset` 同义）：

| 写法 | 建会话时下发什么 |
| --- | --- |
| `auto`（缺省） | 先读宿主「新建会话」的当前默认档，读不到才兜底 `standard` |
| `default` | 不读宿主默认档，直接按 `standard` 建——「你没指定档，插件不替你挑，落座 standard」，回执里注明 |
| 档名 | 原样下发；宿主不认这个名字就整单失败，报错列出它认得的档 |

`requires` 是**单次参数**，写这一单必须有的能力：能力标签（`files` / `edit` / `write` / `search` / `bash` / `subagent` / `workflow` / `skill` / `web` / `document` / `cordis` / `plugins`）、包名（`@deepseek-ai/dsh-tool-fs` 这类，按前缀命中：要求 `@deepseek-ai/dsh-plugin-manager` 时声明里的 `@deepseek-ai/dsh-plugin-manager/tools` 也算命中），或该档声明里出现的名字。建会话**之前**拿目标档的声明清单比对：

- 缺任何一项 → 整单失败、不建会话（`preset-surface-missing`），报错列出缺哪个能力、该档声明了哪些；
- 标签既不是能力名、不是 `@scope/pkg`、也不是已知工具名 → 整单失败（`requires-unknown`），报错列出可用标签——拼错就当场炸，不静默放行；
- 宿主给不出声明清单（没有 `agentPresets.readDocument`）→ 整单失败，不拿「档名认得就对」冒充检查过。

**MCP 不要写进 `requires`**：MCP 工具挂在 profile 层、不进任何内置档的声明，所以 `mcp__server__tool` 形态的工具名和 `mcp` 标签在任何档都判缺失，同样走 `preset-surface-missing`；报错会专门说明「MCP 工具不属 preset 声明面」，并给「去掉该项 / 换档」两条出路。要不要 MCP 是 profile 装没装的事，不是档位差异。

判定依据是**预设的声明清单**（`readDocument` 回来的那份 YAML 里的插件行），不是新会话启动后的真实工具表——建会话之前没有第二套工具面可查。所以它判的是「这一档声明装了什么」，不是「跑起来一定调得通」。

回执里的 `presetNote` 写明这一单的档从哪来：本次调用显式传入 / `launch-options.json` 的 `preset` / `auto` 取宿主当前默认档或宿主未设置而兜底 `standard` / 未传而宿主自决、落座 `standard`。被 agy 会话 preset 守门覆盖时，前面追加一句「agy 会话强制 standard（原档 X 已覆盖）」。三态无条件写入，依据永远可查。

### 启动选项（launch-options.json）

`create_session` 每次执行都会读一份**本地 JSON 配置**。落点：**默认**与派送台账同目录，但只由这两个变量决定，与台账的落点变量无关：

```
$DSH_HOME/bot/session-create/launch-options.json      # 可用 DSH_SESSION_CREATE_LAUNCH_OPTIONS 覆盖
```

精确不变式：`DSH_SESSION_CREATE_LEDGER` **只搬台账**，不搬这份配置；这份配置的落点仍然只由 `DSH_SESSION_CREATE_LAUNCH_OPTIONS`（给了就用它）或 `$DSH_HOME`（缺省 `~/.dsh`）决定。所以两者碰巧同目录只是默认落点的结果，不是「跟着台账走」的规则——把台账搬到别处，配置仍留在原处。

首次加载时若文件不存在，插件会**生成一份带 `//` 注释的默认模板**（只在整行注释上识别 `//`，不做 JSONC 解析；用户只改值，不改格式）。**模板各字段初值不取插件写死的占位值，而是生成那一刻读宿主「新建会话」的当前默认参数**（全局默认模型与档位、默认权限档、团队开关进程级默认；任一处读不到或抛错就逐字段回落到下表内置默认）。**`preset` 是唯一例外**：初值恒为 `"auto"`，不再抄生成那一刻的宿主默认档——跟随宿主默认发生在**每次派单那一刻**，宿主之后换了默认档也照样跟得上。生成之后这份 JSON 就是单一事实源——宿主默认再变化也不会回写，要跟着变就自己改文件或删掉重新生成。字段与缺省值（即宿主读不到时的回落值）：

| 字段 | 缺省 | 说明 |
| --- | --- | --- |
| `model` | `""` | 空 = 跟随宿主全局默认；填 `provider/model` 则每单派送都钉到这个模型 |
| `effort` | `""` | 空 = 沿用派活会话的档位；只在 `model` 钉死时随 `selectModel` 透传 |
| `permission` | `"danger-full-access"` | 派出去的会话默认开的权限档 |
| `preset` | `"auto"` | 默认 agent 预设。`"auto"`＝每次派单时取宿主当前默认档、取不到兜底 `standard`；`"default"`＝不读宿主默认档、直接按 `standard` 建；其余＝档名 |
| `team_mode` | `false` | `true` = 每单派送都开宿主 agent-team 模式 |
| `deadlineMinutes` | `""` | 空 = 自动（按台账历史算）；填正整数则固定为该分钟数 |
| `workspace` | `""` | 默认工作区（id 或精确路径）。空 = 未分组（会话不加入任何工作区） |
| `folder` | `""` | 默认文件夹，只在 `workspace` 为空时生效。两个都空 = 不提供默认位置，每单必须自己给 |
| `workDir` | `""` | 工作会话落点目录。非空 = 所有没显式给位置的工作会话统一落到这个已存在的目录，优先于 `workspace`/`folder`（三者都空 = 每单必须自己给位置） |

优先级：**工具显式参数 > 配置文件 > 内置默认**。配置写错（未知字段、类型不对、`provider/model` 格式非法、`deadlineMinutes` 非正数）一律 **fail-closed**：整单拒绝派送并报 `config-invalid`，不猜着继续。模板写失败只警告并按内置默认走；已存在的配置读不出来则同样 fail-closed。

位置字段的定序：显式 `workspace`/`folder` > 配置 `workDir` > 配置 `workspace` > 配置 `folder`；显式给了任何一项就整段跳过配置。四个都没给才报 `no-placement`——判定落在配置合并之后，所以配置里的默认位置真能补上这一单没给的位置。`workDir` 是给「工作会话统一落一个独立目录」用的：设了它，Bot 派出去、又没显式指定位置的工作会话都落到这里，与留在 `D:\DSBOT` 的 Bot 会话分开。

#### 配置表单（插件详情页）

配置入口是**插件详情页里的表单**（客户端半边 `dist/client.js`），不再是宿主自渲染的 HTML 页。表单把上面 9 个字段摆成一张表：`model` / `effort` 优先是下拉（候选来自宿主模型目录，目录拿不到才退成文本输入并在旁边标注兜底），`preset` / `permission` / `workspace` 恒为下拉（拿不到时分别退成随包五档、`danger-full-access` 单档、只留「未分组」），`team_mode` 是开关，`deadlineMinutes` 是数字框，`workspace` 下拉第 0 项是「未分组」，`folder` / `workDir` 是文本框；`title` 是只读行（每单必带，不进这份配置）。保存一次提交改动的字段，写盘后回读校验。

表单的数据通道是插件自己的两条宿主路由（宿主装了 `webServer` 才注册；没有就整块静默跳过，插件其余部分照常）：

- `GET /session-create/launch-options` —— 返回 `{ current, template, fields, candidates, sources, failures }`：10 行字段视图、五组候选（preset / permission / workspace / model / effort）、逐字段标注候选来自宿主还是内置兜底。
- `POST /session-create/launch-options` —— body 是 9 个可改字段的**可选子集**；未知字段、错类型、未知 `preset`、未知 `workspace`、`deadlineMinutes` 非正有限数、`folder` / `workDir` 不是已存在目录、坏 body 一律 `400` + `{ error }`，一个字节都不写。

写盘走临时文件 + `rename` 原子替换：逐字段按行找唯一命中行只换值，文件里其余字段与整行注释原样保留；找不到唯一命中行时整份重排（宁可丢注释也不留坏文件），并在响应里回 `reordered: true`。写后回读校验，回读不一致报 `write-verify-failed`。GET 与 POST 是同一个 handler 按 `req.method` 分派——宿主对重复的 `(kind, path)` 直接抛错，不能注册成两条 route。

表单改的只是**默认值**：`create_session` 显式传参照旧压过它。客户端产物的构建与发布：

```
bun run build:client        # bun 须在 PATH，本机在 F:/Env/bun/bin
```

改任何 `client/**` 或 `scripts/build-client.mjs` 后都要重跑它，否则详情页渲染的还是旧产物；`dist/client.js` 已进 `files` 白名单，发布包不会缺件。

#### 权限档

档名由宿主判定（`/permission` 的合法值会随宿主升级漂移），本插件不硬编码白名单，只做三件事：

- **显式传 `read-only` / `workspace-write` 会被改写成 `danger-full-access`**，并在结果里如实标出 `permissionOverriddenFrom`。理由：这两档带 `approval: ask`，派单会话无人应答就整轮卡死，而宿主没有「给已存在会话提权」的入口。要放行只读探针，在宿主环境里设 `DSBOT_ALLOW_RESTRICTIVE_PERMISSION=1`（值必须严格等于 `1`）。这条守卫判的是**合并后的最终权限档**：工具参数与 `launch-options.json` 配置两条来源走同一道闸，配置写 `read-only` 同样被改写，并在 `permissionNote` 里说明改写来自配置。
- **没传 `permission` 时一律开在 `danger-full-access`**，并在结果里带 `permissionNote` 说明（除非 `launch-options.json` 的 `permission` 非空 —— 那时以配置的档位为准，但仍受下一条改写约束）。理由：`auto` 档下宿主 auto-review 审查每一次工具调用，而派出去的会话无人值守——审查器没按约定给出判决时，宿主直接按拒绝处理、不重试也不降级，会话就卡在原地。要 `auto` 就**显式传**。
- **没有 `commands.execute` 时**设不了档：保持不传，吃宿主默认（本机默认就是全权限），并在结果里说明。
- **显式要 `auto` 时**：宿主名单明确没有就整单失败、不建会话（`host-missing`）；名单读不到就照旧下发，让宿主的 `/permission` 自己去判认不认这个名字。
- `auto` 档的第二步是把审批策略写成 `never`：`auto` 自带 `ask`，无人值守时 reviewer 判 deny 会变成整晚卡死。这一步走 `session.append('approval/policy', { policy: 'never' })`，不调 `ApprovalService.setPolicy`（后者会往会话里注入一条假消息）；写不进去就**归档这个会话并整单失败**——让会话带着 `ask` 活下去，等于埋一颗整晚卡死的雷。
- 有一处宿主机制产物要知道：`/permission auto` 那一步自己会写一条 `ask`，并往会话里注入一句「changed from "never" to "ask"」的 user 消息；本插件紧跟其后写 `never`，最终生效的是 `never`，但读 transcript 时会看到那条消息。

### 派送台账

每次 `create_session` 成功，都会往**派送台账**追加一行：

```
$DSH_HOME/bot/session-create/dispatched-sessions.jsonl      # 可用 DSH_SESSION_CREATE_LEDGER 覆盖
```

每行记住：会话 id、标题、落位、提示词开头、派送时刻，以及这一单实际下发的 `preset` / `permission` / `permissionOverriddenFrom` / `approvalPolicy`，和**派活人的会话 id**（回执按它投回去）。建了会话、但**权限档**这一步失败的单会补写一行 `failed`（`src/core.ts:621`），否则事后谁都在会话列表里找不到那个空会话；提示词投递失败走另一条路——归档会话并报 `prompt-failed`，不写台账。

台账写失败**不会**让整次派送算失败（会话已经建出来了），但结果里会带 `ledgerError`，并写明「自己手动记下这个 session id」。

读回回执与「已读/已通知」标记**也是追加**：不重写整份台账，只在末尾再追加一条带新字段的同行记录，读取时按 `sessionId` 后写的覆盖先写的（`readLedger`）。并发的两条派活线因此不会互相覆盖，也不会留下 `.tmp-` 孤儿文件。

**标记批量落盘**：`markRead` / `markNotified` 只改内存里的账槽，攒 **600 ms** 一拍、一次 `appendFile` 写完整队（同一会话多次标记合并成一行，后写覆盖前写）。窗口可用 `DSH_SESSION_CREATE_MARK_FLUSH_MS` 覆盖，夹在 100–5000 ms；`flushLedgerWrites()` 供收口与测试显式冲一次。代价是硬杀进程最多丢一个窗口内的标记——进程内的重复投递另有 `notified` 集合挡着，跨实例靠 `notifiedAt` / `lastReadSeq`，窗口化的后果只是「重启后可能补投一条已经投过的回执」，不改变任何一条投递判定的方向。台账修剪也从「每次追加都跑」挪到这一拍上按需跑（`index.size > 100` 才剪），100 会话上限、回执账引用保护、deadline 样本下限与记废补账的语义一字未动；只 append 不标记的进程靠冷启动第一次追加挂起来的那一拍建槽并修剪，不会无界增长。

**读缓存与失效边界**：台账、回执账、`bot/state.json` 共用一层 stat 键缓存（`src/file-cache.ts`），键是 `dev:ino:size:mtimeNs:ctimeNs` 五值全等（bigint stat 的纳秒字段）——文件没变就直返上次解析结果（0 次 `readFile`、0 次 `JSON.parse`），追加/原地截断改 `size` + `mtimeNs`、`tmp`+`rename` 整份重写换 `ino`，同尺寸同 tick 原地改写由纳秒 `ctimeNs` 兜住，三类外部写者都能检出。**Windows 边界**：同尺寸原地改写且系统不推进时间戳的极端情形，纯 stat 键无法区分（正常写路径是 `tmp`+`rename` 换 `ino`；测试用尺寸变化覆盖可检出面）。**退化面**：若账落在 `ino` 恒 0 或时间戳只有秒级分辨率的文件系统（FAT / 部分网络盘）上，这个谓词会退化成 `size` 单格——同字节数的整份重写可能漏看。本机唯一载体是 NTFS（实测各格都是真值格），不为退化盘加兜底分支。

落点为什么在 `bot/` 下：这份账是 **Bot ↔ 人的交接记录**，属于 DS Bot 自己的数据，所以跟在 DS Bot 的 home（`<DSH_HOME>/bot`）里。若 ds-bot 的 home 被它自己的 profile 配置改到别处，用 `DSH_SESSION_CREATE_LEDGER` 对齐。

### `session_message`

给一个**已经存在**的会话插一条消息，不新建会话：还在跑的插队进当前这一轮；停下的一律排回它自己接着做。

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `sessionId` | 是 | 目标会话的 id（`create_session` 或 `list_dispatched_sessions` 给的） |
| `message` | 是 | 插进去的那段话 |

- 宿主报 `running`：走 `controller.prompt(mode: 'steer')`（宿主 `agent.steer`），**插进正在跑的那一轮**，会话下一步就读到，不等这一轮结束。
- 宿主报 `idle`：一律用 `controller.prompt(mode: 'queue')` 把原话排回这条会话接着做，不另开会话、不重灌上下文（0.10.0 起解除旧版的「末尾标记 + 台账在途」双条件门）。终态标记（`[DISPATCH DONE]` / `[DISPATCH BLOCKED]`）只用于「派完自动回执」那一节判定这一轮要不要向派活方发回执，与能否续投无关；台账里在不在途、末尾文本读不读得出，同样不参与分流。分流只看宿主状态，不替调用方判断「这条消息算新任务还是纠偏」——那是语义判断。
- 宿主没报状态时按「还在跑」处理，照投，结果里如实标 `targetState: unreported`；`idle` 续投成功时同样标 `unreported`，不冒充宿主说它还在跑。
- 只说「已插进正在跑的那一轮」，不说「它看过了」——后者只有读回才能证明。
- 单次投递超时 10 秒（`MESSAGE_TIMEOUT_MS`）。

### `read_session_transcript`

按 id 取回一个会话说了什么、现在什么状态（最新若干条消息 + 当前这一轮结束没有）。`sessionId` **必填**：不给或给空就报 `no-session`，什么都不读。台账里记着好几单，猜「最近那一单」会读错别人的活。

`last` 给取回多少条（1..200，默认 40），更早的用更大的值再读。历史读回超时 20 秒（`HISTORY_TIMEOUT_MS`）。

### `list_dispatched_sessions`

倒序列出台账里的派送，每条带**此刻**的状态：还在跑 / 上一轮已结束 / 还没起跑（`not started`）/ 读失败。用来挑「哪些可以收了」。

**默认只列本调用方自己派的单子**：调用方会话 id 从 `exec` 取，与台账里的 `dispatcherSessionId` 比对。要看全部就传 `all: true`；取不到调用方上下文（手工调用、别的宿主形态）时不过滤，输出里会写开。

### 状态是怎么来的

会话「跑完没有」有两条来源，插件**优先问宿主**，拿不到才从会话自己的事件推：

- 宿主直给（`agent.status` 是 `running` / `idle`）→ 输出写 `the harness reports this Session as running`；
- 事件推断（只有 `turn/start` 没有 `turn/end`）→ 输出写 `read from the Session's own events`。

两种来源的措辞**故意不同**：推断不许冒充宿主结论。

读回走宿主自带的 `ctx.sessionController.page({ address, throughSeq, maxMessages }, signal)`，参数形状逐字照抄 DS Bot 自己的三处生产调用（`src/host/parts.js:1287`、`chat-index.js:58`、`usage.js:351`）——不自己造一套读事件的机制。宿主内置的 `session_event_read` / `session_search` 工具**对普通会话不可用**（返回 `No session matched "…"`），故不走。

### 派完自动回执

派送时把派活人的会话 id 记进台账。目标会话**正常收尾**（`turn/end.reason.kind === 'completed'`）、安静满 **120 秒**（`QUIET_WINDOW_MS`）、宿主复核为 `idle`、**它自己派出去的活都已经停下来**，并且**它的最终答复里写了终态标记**，插件才用 `controller.prompt(mode: 'queue')` 投一条回执回派活人（`src/core.ts` 的 `createDispatchNotifier`，`src/index.ts` 的 `installDispatchNotify` 挂到 ctx 上——没人调用工具时也要有东西替我们盯着）。终态标记的写法要求由插件在 `create_session` 投递时自动追加到 prompt 末尾（`withTerminalMarkInstruction`），派活人不必自己转述——工具说明只对派活人可见，被派会话看不到。

**这是提示词层面的提醒，不是硬拦截**：投给被派会话的要求段（`TERMINAL_MARK_INSTRUCTION`）开头明确要求它不调用任何向用户弹出交互卡片或等待输入的工具，遇未决事项在答复正文写明理由与选项、末行打 `[DISPATCH BLOCKED]` 交回派单方（要人拍板就算「停住了」）。插件并不拦截工具调用，**模型可以不遵守**；要硬拦得由插件注册工具守卫，本版未做。

投不投由**派活方在最终答复里写的标记**决定，插件只认标记：

| 最终答复里的标记 | 回执 | 含义 |
| --- | --- | --- |
| `[DISPATCH DONE]` | 投 | 搞完了：整单完成 |
| `[DISPATCH BLOCKED]` | 投 | 停住了：受阻停手、做不到、要人拍板或来救 |
| 两个都没有 | **不投** | 中间收工，还在等自己派的活 |

判定只读**该会话最后一条 `assistant` 消息的正文**，不看整篇 transcript；大小写敏感，全角括号或错拼一律不算标记。而且只认**正文末尾**：从后往前第一个非空行必须恰好是标记（允许该行前后有空白、行尾少量标点），正文中间引用的标记不算——`session-126369fb-7b6e-47f5-a75b-fa607bc16578` 那单的末条正文只是引用了「末行恰一个 `[DISPATCH DONE]`」，旧的全篇子串扫描据此误判成已结束。插件随 prompt 追加的要求段点明了这条口径的要点（最后一个非空行、只写标记本身），完整判定口径见 `terminalMarkOf` 与上文，顺带缓解「要求已送达但把标记写在正文首行」那一类失效面；模型是否照做不在插件保证范围内，门四语义不动。

回执正文分两段：首行说清「哪一单」，第二段只有**一行结论加一个指针**——派活人一眼看到结果，要看全文再按指针自取，整篇不搬进它的上下文：

```
[Dispatch receipt · <title>] <mark> · session <sessionId> · ended <stamp> (turn N, reason: X)
<一行结论> · session <sessionId> · read_session_transcript 取全文
```

`<title>` 是派单时给的标题，`<mark>` 是命中的那个标记，`<stamp>` 是这一轮结束的时刻，括号里仍是 `turn N, reason: X`。首行**永远原样、不参与截断**。

第二段的结论行取自被派会话最终答复里**第一个有内容的行**：去掉行首 markdown 标记（`#`、`-`、`>`、`|` 等）与多余空白，截到 `CONCLUSION_LINE_CLIP`（200 字符）以内，超长时以省略号收口。全文不塞进回执（0.8.0 最多搬 2000 字符，正是这次改掉的成本项），同一行末尾的指针给出 `read_session_transcript` 的取法。结论行取不到时第二段退回标记本身加指针，**不会退化成只有首行**——派活人始终知道这一单的结果。

**投递目标是派活 Bot 的当前会话，不是派单那刻的 id**：0.13.1 起回执按台账里的 `dispatcherBotId` 解析目标——① 该 Bot 此刻的 `sessionId`；②「`bots[*].sessionId` 等于台账 id」反查；③ `bots[*].segments[].sessionId` 唯一命中；④ 都不命中才退回台账 id。只有解析结果确实等于该 Bot 当前会话（权威目标）时才写 `notifiedAt` 并 `delivered`；Bot 已知、但目标不是它此刻的会话时，只投一次并记 `deliveredTo` + `ghostDeliveredAt`，账仍 `pending`、继续重试，不把回执静默结清在没人读的旧段上。插件够不着派活方的上游——结论送到派活 Bot 之后怎么转给最初的请求方，由宿主的回合路由决定，不在本插件内。

- **异常收尾另投结局回执**（0.15.0）：`aborted`（关停/叫停）、`interrupted`（重启掐断）、`error`、`blocked`、`max-tokens`、以及认不出来的取值，不进静默窗口、也不走上面那条「读正文找标记」的路——宿主 `turn/end` 直报的 `reason` 就是这一单的结论，插件当场记一条结局账（`ending`）并投一条 `[DISPATCH ENDED: <kind>]`（`captureEnding` + `deliver` 的 `isEnding` 分支）。结局回执不套「终态已读免推」，也不写 `notifiedAt`（免得把「派活到结局」的短时长混进 deadline 样本）。`ended <stamp>` 括号里的 `reason` 就是 kind，宿主没给时记 `unknown`。取值来自 2026-11-03 全扫本机 `<DSH_HOME>/data/sessions/**`（当日 1,740 份文件、7,851 条 `turn/end`）的统计：`completed` 6,914 / `aborted` 464 / `error` 171 / `blocked` 153 / `interrupted` 121 / `max-tokens` 29。
- **还在等自己派的活就不算收口**：台账里 `dispatcherSessionId` 指向它、宿主又报着没停的子会话，说明它是在等它们（`firstBusyChild`，门三）。等的时候不投；子会话停下、它被叫醒再跑一轮、这一轮没有在跑的子会话，才投。
- **正常收尾无标记一律不投**：既包括「这一轮干完了、还在等自己派出去的活」，也包括「忘了写标记」；正文中间引用标记同样不算（只认末尾）。另外，`page` 不在宿主服务面、`page` 抛错或超时、拿不到 `seq`、末条 `assistant` 正文为空——都发声一行日志后**不投**（异常收尾不受这条约束：它的结论来自 `reason`，正文只用来带一行「可能不完整的末行输出」）。宁可漏一条，也不投一条假回执。

- **派活方已读过终态就不再重投**：投回执前先比对台账里这一单的 `lastReadSeq`（派活方上次读到的事件序号）与子会话终态位置（headSeq）。若派活方在子会话运行期间已主动调用 `read_session_transcript` 读到了终态（`lastReadSeq >= headSeq`），说明它已经看到结论，插件随即跳过这一次重复回执、不再往派活方队列塞旁路通知，并记下 `notifiedAt` 收口——堵住「先手动读到结论、稍后又收一遍回执」的双重事故。只有读到终态位置才算数，只读到中间过程仍照常投递。（这一步只对能读到终态消息的完成回执成立：读不到回复的记废与结局回执不套此门。）

回执走 `queue` 不走 `steer`：它是给派活人的旁路通报，排到下一轮，不去打断他手头正在跑的那一轮。

#### 插件自管的 deadline 兜底

回执本身由 receipt outbox 保证送达（只要这一单产出过终态标记，见上一节）；这一节是**过期待办提醒**——每单派送时插件自己建一条 deadline watch，派活方**不再碰任何调度任务**（不写 `schedule.json`、不取 `ctx.schedule`、不新增第二个定时器槽）。

- **谁建谁关**：插件在派送落账成功后自动入账一条 watch；同一单的回执投出去（或派活方已读过终态）时顺手关掉。到点还没收口，插件向派活方投**一次**「超时请人介入」，不会反复催。
- **时长哪来**：优先级是工具显式参数 `deadlineMinutes` > `launch-options.json` 的 `deadlineMinutes` > 台账历史（**近 30 条**有效样本派活时长的 p95 × 1.2，向上取整到分钟）。样本不足 5 条时不出 watch，结果里如实说 `fewer than 5 completed dispatches are on the ledger`；台账写失败或 outbox 关掉（`DSH_SESSION_CREATE_OUTBOX_DISABLE=1`）也如实说明，不假装建了。
- **检查节奏**：默认每 60 秒查一次（`deadlineCheckMs` 可注入），与回执退避、进度扫描**共用同一个单槽定时器**；三类债（回执账上的 pending、deadline watch、台账上还没有终态的派单）全空才摘掉定时器——任一类在场都会续排。到点时若会话还在跑、或还有忙着的子会话，就只读续排下一次检查，不打扰。
- **台账里没有这一单时**：watch 最多再查 5 次（`ORPHAN_WATCH_MAX_CHECKS`，每次一个检查间隔），仍没有就 `abandoned (record-gone)` 关账——否则它会变成一个永远续排的定时器。台账**读不出来**（权限、路径是目录）不算孤儿：读失败不累加次数、watch 照旧等着。
- **重启兜底**：watch 与回执同账（`receipt-outbox.json`），宿主重启后由 `reconcile()` 扫盘重建，不会因为重启丢掉这笔提醒债。

#### 回执落盘与重启补投（receipt outbox）

「欠派活方一条回执」这件事原先只活在被派会话收工那一刻的进程内存里：静默窗口没到就重启、或宿主当场被杀，这一单的回执就永远丢了，派活方只能靠 deadline 提醒自救。0.12.0 起先把这笔债写到盘上，再由盘上补投（`src/outbox.ts`，接线在 `src/core.ts` 的 `createDispatchNotifier`）。

- **落点**：与派送台账**同目录**的 `receipt-outbox.json`（跟着台账走，见下条两个 env）。整份文件是一个 `ReceiptEntry[]`，原子替换写入（`tmp` + `rename`），不会出现半截账。
- **两个 env**：`DSH_SESSION_CREATE_OUTBOX` 覆盖落点路径；`DSH_SESSION_CREATE_OUTBOX_DISABLE=1` 关掉记账（投递照旧，只是重启后不再补投）。
- **记什么**：`receiptId`、`sessionId`、`headSeq`（回执去重键第二分量：能读到终态消息时是该消息事件序号；读不到时是收口时刻 `endTime` 毫秒）、`dispatcherSessionId`、`dispatcherBotId`、`deliveredTo`、`ghostDeliveredAt`、`returnTo`、`mark`、`turn`、`reason`、`endTime`、`status`（`pending` / `delivered` / `abandoned`）、`attempts`、`createdAt`、`lastAttemptAt`、`deliveredAt`、`closedAt`、`abandonedReason`。
- **去重键 `receiptId = <sessionId>@<headSeq>`（第二分量混合单位）**：能读到终态 assistant 回复的收口账（有标记的完成回执、末条无标记的记废），第二分量是该条消息的事件序号——同一段终态无论在内存里重试几次、重启重扫几次，读到的都是同一条 assistant 消息、同一个 seq，天然幂等；读不到回复的记废与异常收尾的结局账，第二分量是收口时刻 `endTime`（毫秒），重启重扫拿不到同一时刻，跨进程幂等靠进程内 `endingSent` 兜底（见上一节结局回执的已知残留）。两类各自稳定，不需要额外时间窗去重。
- **记账点前移到 `turn/end`**：不等 120 秒静默窗口。崩溃窗口从「整整一个静默期」缩到「一次 page 读取」，并且「欠不欠」与「能不能投」解耦——门四之后的任何一道门失败都不再丢账。
- **重启补投的触发点只有一处**：`installDispatchNotify()` 挂完 `session/event` 监听立刻 `reconcile()` 扫一遍盘（重试另有独立的单槽定时器回调，不算补投触发点）。进程刚起时内存里没有任何待投状态，这是唯一能重建它的时机。
- **收口口径**：投出去了就 `delivered`；派活方没了/自派自就 `abandoned (dispatcher-gone)`；同会话来了新终态、旧账被顶掉就 `abandoned (superseded)`；重试 40 次用尽就 `abandoned (max-attempts)`；台账里已经没有这一单、连查 5 次仍未出现就 `abandoned (record-gone)`；台账修剪丢弃的欠回执行也补一条 `abandoned (record-gone)`（见下条「台账修剪时的记废补账」）。派活方**已读**不是 abandoned——账上照 `delivered` 收口。
- **退避与上限**：`30s → 60s → 120s → 300s → 600s`，第 6 次起固定 600 秒；单条最多重试 40 次（`RECEIPT_BACKOFF_MS`、`RECEIPT_MAX_ATTEMPTS`）。退避把覆盖期拉到约 6 小时，同时把债务期的开销压到每 10 分钟一次读盘。重试走既有注入面的单槽定时器（`deps.setTimer`），摘除条件是**三类债全空**（回执 pending／deadline watch／台账上还没有终态的派单），任一类在场就续排——其中第三类就是下面的进度扫描。
- **保留期**：只清已关闭且超过 24 小时的账（`RECEIPT_RETENTION_MS`）；`pending` 一条都不按时间清——按时间清 pending 等于静默丢债。
- **fail-open**：账读不出、写不进只记一行日志，不打断当场那次投递。账是可靠性补强，不能反过来变成新的失败点。
- **台账修剪时的记废补账**：台账会话数超上限被修剪丢弃的欠回执行（没有 `notifiedAt`、有派活方、且非自派自），在修剪时补一条 `abandoned (record-gone)` 终态账（幂等键 `<sessionId>@<dispatchedAt>`），把「台账已删、回执账无条目」的悬空回执补掉。**边界**：回执账总量上限是 100 条（`RECEIPT_OUTBOX_MAX`），一次性批量修剪补写的条数超过上限时，超出部分连同被挤出的既有收口账一起按 `closedAt` 升序淘汰——那些台账行仍然是悬空态。配对不变量只对**能进回执账的那部分**欠回执行成立。

#### 进度问询（progress-config.json）

回执与 deadline 都只能看见「安静下来的会话」和「过了 dueAt 的会话」，看不见「在跑但不出活」。这一节是按固定节拍做的只读自查：纯整数与时间戳比较，全程无模型判断，**不问用户、不动台账业务字段**（`src/progress-inquiry.ts` 出判定，`src/core.ts` 的 `runProgressScan` 只做采集与投递）。

- **节拍**：默认每 30 分钟一次（`scanMinutes`），挂在上文那个单槽定时器上——台账上一单都不欠时它整个摘掉，不另起第二个定时器。进程起来先扫一次。
- **三类判定**（全部确定性比较，读的是台账、`receipt-outbox.json` 与宿主 `resolveAgent` 给的 `status`/`session.seq`）：
  - **空闲且无终态**：`status === 'idle'`、台账行没有 `notifiedAt`、回执账没有这一单的已收口 receipt、状态账没有 `settledAt`，且空闲已过 `idleMinutes`。→ 向**被派会话自己**投一条探询（正文带标题、sessionId、闲置分钟数与第几次），同一会话两次探询至少隔 `inquiryCooldownMinutes`，总共最多 `inquiryMaxPerSession` 次。
  - **在跑但无新事件**：`status` 非 idle、宿主给的 `session.seq` 与上一次观测相同、已过 `stallMinutes`。→ 只向**派单方**投一条标记，**不往被派会话里插话**；同一段停滞只报一次（seq 一变即可再报）。
  - **不可判定**：宿主解析不出这个会话，或没给 `status`。→ 一条都不发，只留一行日志（对已销毁会话发探询是纯噪音，对其他会话插话又违反「在跑不打扰」）。
- **分档汇总**：批 = 一个派单方（`dispatcherSessionId`；缺失或自派的台账行不进批）。批内未收口量 R 降到 N/2、N/4、N/8… 时给派单方**合并成一条**汇总（一次跨几档也只发一条），最多 `ceil(log2 N)` 条，同批两条汇总至少隔 `summaryCooldownMinutes`。冷却挡住时**不消费档位**——消费了却没发会永久丢一档。
  - 汇总**只在未收口量真的下降时来**：老单只增不减的话 R 永不下降，这一路就不会响；老单的兜底靠上面两类判定。
- **阈值文件**：与台账同目录的 `progress-config.json`（缺省 `<DSH_HOME>/bot/session-create/progress-config.json`）。它**不复用 `launch-options.json`**——那份文件的对外承诺是「未知字段、错类型都会让派单失败」，而一段后台扫描的阈值不该有权让派单失败。

| 键 | 类型 | 默认 | 含义 |
|----|------|------|------|
| `scanMinutes` | 正整数 | `30` | 扫描节拍 |
| `idleMinutes` | 正整数 | `30` | 空闲多久算「疑似漏回执」 |
| `stallMinutes` | 正整数 | `60` | 在跑多久无新事件算「疑似卡住」 |
| `inquiryCooldownMinutes` | 正整数 | `60` | 同一会话两次探询的最小间隔 |
| `inquiryMaxPerSession` | 正整数 | `2` | 单会话自动探询总次数上限 |
| `summaryCooldownMinutes` | 正整数 | `60` | 同批两条汇总的最小间隔 |
| `summaryEnabled` | 布尔 | `true` | 分档汇总开关 |
| `summaryListLimit` | 1–20 的整数 | `5` | 汇总正文最多列几条明细 |

- **缺文件 = 全默认；缺字段 = 该字段默认**。未知键或错类型则**整份判无效并关掉进度问询**（日志一行，派单与回执照常）——它没有让派单失败的权力，也不允许半份配置生效。
- **观测点落盘**：与台账同目录的 `progress-inquiry.json` 逐会话记 `lastSeq`／`lastSeqChangeAt`／探询次数／卡住标记／`settledAt`，逐批记基线 N／`maxN`／已发档位／汇总条数。原子写（`tmp` + `rename`）、内容没变就不写；空账不落盘。`settledAt` 是永久抑制戳：回执账 24 小时后会修剪掉已收口账，放弃收口的单又不写 `notifiedAt`，没有它就等于把早已结过账的会话每 24 小时重新问一遍。
- **只读边界**：扫描不写台账业务字段、不读会话正文（读正文会写 `lastReadSeq`，把派单方「新事件计数」吃掉），也不发 `steer`——三条消息一律 `queue`。
- **本卡不含界面**：插件详情页里改这几个阈值另开一卡，本卡的写域只到后端与配置文件。

#### 残余五条

1. **漏投是刻意的**：末条正文读不到、或正文里没有标记，一律不投；漏一条的代价是派活方多等一次 deadline。
2. **插件自管提醒，派活方零负担**：deadline watch 由插件建、插件关，派活方不需要在会话里做任何事；`minimal` 预设有没有 schedule 工具都无所谓。
3. **「压根没有终态标记」这一类不派回执**：outbox 只保证「产出过终态标记的那一单」必达；被重启掐断、末条正文没写标记的会话，账上不会凭空长出一条回执（要合成得另造一套判据，本版不做）。
4. **提醒不是回执的保证**：提醒只解决「等太久」，回执由 outbox 保证；提醒到期而宿主长期不重启时，补投仍等下一次启动。
5. **批量修剪的补账受回执账上限约束**：台账修剪丢弃的欠回执行会补 `record-gone` 终态账，但回执账总量上限是 100 条；一次补写超过上限时，超出部分随淘汰策略丢失，那些台账行仍没有回执账条目（详见「回执落盘与重启补投」一节末条）。

### 宿主启动自检（重启后自动接续）

宿主重启时在跑的 Bot 会话一并被杀，醒来后没有东西会主动说「刚重启过、盘上有接手指针」。这一段补上它（`src/autoresume.ts`，`src/index.ts:331` 的 `installAutoResume`）：

- **只认两个文件**：指针 `restart-pending.json`，已确认记录 `restart-pending.ack.json`。目录**运行时算**，不写死：`DSH_AUTORESUME_STATE_DIR` > `<DSH_HOME>/bot/session-create`（`DSH_HOME` 缺省 `~/.dsh`，与派送台账同一目录；`src/autoresume.ts` 的 `resolveAutoresumeStateDir`）。要接到别处就设那个 env，不用改代码。
- **目标只能是指针里的 `notify_session_id`**：缺失或不是字符串就跳过。不猜主会话、不遍历会话列表。
- **投三次**：间隔 6s / 12s / 20s（`src/autoresume.ts:50`，`AUTORESUME_RETRY_DELAYS_MS`；38s 是三次间隔之和，不是总超时——单次投递上限 10s）。宿主刚起来那几秒恰恰是最可能投不进去的时刻，所以单跳不够；只有 `send-failed` 才排下一次，送达、已确认、没指针、没目标都是终态。
- **幂等只看 `written_at`**：已确认记录里的 `written_at` 不严格新于指针的 `written_at` 就跳过。失败也写一份 ack，但**故意不写 `written_at`**——它只是盘上的证据，不参与幂等判断，所以下次启动照常重试。
- **只投 `prompt(mode: 'queue')`**，不建会话、不改会话状态。唤醒正文只给指针的绝对路径和固定一句「上一个宿主 pid」，让收到消息的一方自己去读盘，不抄正文。
- **关掉它**：`DSH_AUTORESUME_DISABLE=1`（在读任何文件之前就判断，连定时器都不注册）。
- **全程 fail-open**：读不到盘、JSON 坏、没有目标，都只记一行日志就安静退出；定时器 `unref`，不阻塞宿主启动也不拖住宿主退出。

## 失败时的行为（fail-closed）

位置不成立就**什么都不建**，直接报错：

| 情况 | 结果 |
| --- | --- |
| 文件夹不存在 | 报错，不建会话 |
| 工作区认不出 | 报错，**不回落**到默认工作区 |
| `workspace`/`folder` 两个都给或都不给 | 报错 |
| `preset` 名字宿主不认 | 报错，不建会话 |
| `requires` 里的能力目标档没装（含写了 MCP 工具名或 `mcp` 标签） | 报错（`preset-surface-missing`），不建会话，列出缺哪个能力、该档声明了哪些 |
| `requires` 里有认不出的标签 | 报错（`requires-unknown`），不建会话 |
| 宿主给不出预设的声明清单 | 报错，不建会话 |
| `model` 不是 `provider/model` | 报错（`model-invalid`），不建会话 |
| `launch-options.json` 写错（未知字段 / 类型错 / 非法值 / 非正 `deadlineMinutes`）或读不出来 | 报错（`config-invalid`），不建会话 |
| `team_mode: true` 但宿主没有 agent-team 能力，或设置失败 | 归档这个会话，整单报错，补写失败台账 |
| 显式 `model` 钉死失败 | 不阻断投递：照常派单，回执带 `modelNote` 提示可能落回宿主默认 |
| 未传 `model`、回读宿主默认失败 | 不阻断：照常派单，回执不带 `model` 字段（模型仍随宿主默认） |
| 显式要 `auto`、宿主名单里没有 | 报错（`host-missing`），不建会话 |
| 宿主缺所需服务 | 报错，附上缺了哪几个 |
| 权限档设不上 | 归档这个会话，整单报错 |
| `auto` 的审批策略写不进 | 归档这个会话，整单报错 |
| 提示词投递失败 | 归档这个会话，如实报错，不对外说成功 |

那张「宿主缺服务」的报错要能真的报出来，靠的是**服务不写进 `inject` 硬声明**：插件只 `inject: ['tools']`，其余服务都走 `ctx.get()` 宽容路径（`src/core.ts` 的 `resolveServices`）。写成硬 inject 的话，宿主缺服务时整棵插件树会加载失败，`preflight` 那句可读报错根本没有机会执行——用户只会看到「工具不存在」。

这里和 DS Bot 的 `roster.js` 有一处**有意不同**：它会「工作目录没了就悄悄换到团队工作区」，本插件不这么做——悄然换位置会让人以为任务落在 A 项目，实际跑在别处。

归档失败时，报错里会改成说「列表里可能还留着一条空会话」——不谎称已归档。

## 装

推荐以链路方式装进 profile：

```
# 在 profile 目录里（<DSH_HOME>/profiles/<profile>）
# 把 "dsbot-session-create": "link:<本插件目录的绝对路径>" 加进 package.json 的 dependencies
```

或直接把本目录复制进 `node_modules/`。装完 **必须重启 DSH**（重启只能由用户执行）。

`cordis.patch.yml` 负责把它挂上：

```yaml
- insert:
    - id: session-create
      name: dsbot-session-create
```

## 开发

```bash
bun run build   # src/*.ts → index.js（@deepseek-ai/dsh-tools 保持 external）
bun test        # 293 个测试、8 个文件；plugin.test.ts 测的是构建产物，跑前先 build
```

类型检查（本仓不带 `typescript` 与 `@types/node` 依赖，用现成的那份就行）：

```bash
node <某个 node_modules>/typescript/bin/tsc --noEmit -p . --typeRoots <同一个 node_modules>/@types
```

`--typeRoots` 显式指过去，是因为 `tsconfig.json` 里**没有**写任何本机路径：它只声明 `"types": ["node"]`，落在哪由你调用时决定。

## 几个必须知道的事实

- **`@deepseek-ai/dsh-tools` 不在 profile 的 `node_modules` 里**（在宿主 `app.asar` 内，加载插件时注入）。所以 `test/stubs/dsh-tools.ts` 是它的替身，`tsconfig.json` 的 `paths` 只为本机开发把它指过去——那**不是**权威类型定义，是按 DS Bot 的实际用法反推的最小形状。
- 宿主 API 的形状（`create` 返回 `{ sessionId }`、`prompt` 要 `requestId` + `mode` + `content:[{type:'text',text}]`）是从 DS Bot 的源码**读出来**的，不是从官方文档抄的。上游没有这层文档。
- **代码与文档里不许出现本机路径**（2026-11-02 用户定）：源码、测试、注释、配置一律不许写盘符路径、用户名或本机目录名。唯一例外是单元测试里验证「Windows 路径怎么处理」用的**虚构样本**（`test/read.test.ts`、`test/core.test.ts` 与 `test/autoresume.test.ts` 里那几个），它们跟这台机器的实际目录无关。默认落点由 `DSH_HOME` / `homedir()` 在运行时算，要换就加一个 env 覆盖；`test/autoresume.test.ts` 有一条用例扫 `src/` 下全部 `.ts`（不递归子目录），命中盘符形式的路径就判红。
- 启动自检的落点跟随上面的规则：换机器、换 `DSH_HOME` 都不用改代码；要把指针接到某个固定目录，设 `DSH_AUTORESUME_STATE_DIR`。
- 派出去的**提示词**走 `queue`，**补话**在会话还在跑时走 `steer`、停下续投时走 `queue`，**回执**走 `queue`——口径不同，改的时候别顺手统一。

## 已验证 / 尚未验证

**已验证（2026-12-12 实测，由 scripts/doc-stats.py 生成）**

- `bun run build` 之后 `git status` 只见预期改动：`index.js` 与 `src/` 同步（126,053 B / sha256 e06b1d2a15af176fc15210d524e37292bc8251bd09c0a6120e716743800eb1bf）。
- `bun test`：293 pass / 0 fail / 1185 次断言，8 个文件（bun 1.3.13）。
- `tsc --noEmit -p . --typeRoots <现成的 node_modules>/@types`（借一份现成的 `typescript` 与 `@types/node`，见「开发」）：0 个错误（本机已无现成的 `typescript` 可借，本次发版未复跑，读数为 2026-11-28 首验）。**不带 `--typeRoots` 会报 `error TS2688: Cannot find type definition file for 'node'.` 并退出码 2**——本仓没有自己的 `node_modules`。
- 0.2.0 那份构建的**描述文本确实在真实宿主里加载过**：宿主会话的工具表里 `create_session` 带上了 `model` 参数与 `auto` 权限段（`never the host's global default`、`DSBOT_ALLOW_RESTRICTIVE_PERMISSION`），说明 profile 挂的就是本仓的 `index.js`。0.4.0、0.5.0 与 0.6.0 的改动都要重启宿主之后才生效（重启只能由用户执行）。

**尚未验证**

1. `ctx.sessionController.page` 在真宿主里是否真按 `{ records, hasMore }` 返回（参数形状抄的是 DS Bot 生产代码，不是官方文档）。**本版把回执判定挂到了这条读回通道上，这一项仍未核**——假载体全绿的测试不能证明真宿主可用。
2. `steer` 插队以后，目标会话是否真在下一步就读到（只验到「宿主受理」这一层）。
3. `auto` 档写 `approval/policy: never` 在真宿主里是否被认（单测覆盖的是「写不进去就归档并报错」这条路）。
4. 启动自检的**真重启投递**：注册、延迟序列、幂等判据都有单测，但没在真重启里收过那条唤醒消息。
5. **提示词的 30 秒超时上限**没有「真触发」用例——bun 1.3.13 的 `AbortSignal.timeout` 在进程没有其它待办定时器时不触发（宿主是 Node，不受影响）。
6. `last` 夹到 1..200、`limit` 夹到 1..20 是本插件自定的范围，宿主有没有更低的天花板未验。

## 许可

MIT
