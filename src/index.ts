// 宿主半边：注册三个工具 —— create_session（派送）、read_session_transcript（按 ID 读回）、
// list_dispatched_sessions（看派送台账与各条此刻的状态）。
// inject 只声明 tools：其余平台服务走 ctx.get() 宽容路径（core.resolveServices）。
// 理由见 docs/chief-session-create-capability-20261026.md §三.8——硬 inject 会在宿主缺服务时
// 让整棵插件树加载失败，preflight 那句可读报错就永远不会被执行。
import { defineTool } from '@deepseek-ai/dsh-tools'
import { installAutoResume } from './autoresume'
import { installPanel } from './panel'
import {
  SessionCreateError,
  createSessionIn,
  defaultBotStatePath,
  resolveReturnTo,
  type CreateSessionOptions,
  dispatcherSessionOf,
  installDispatchNotify,
  listDispatchedIn,
  messageSessionIn,
  preflight,
  preflightMessage,
  preflightOptions,
  preflightRead,
  readSessionIn,
  resolveServices,
  stamp,
  type CreateArgs,
  type HostCtx,
  type MessageArgs,
  type MessageResult,
  type ReadArgs,
  type Transcript,
} from './core'
import { fallbackPresetPrompt, loadPresetPrompt } from './preset-prompt'

export const name = 'session-create'
export const inject = ['tools']

const output = {
  schema: { type: 'string' },
  render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
}

const CREATE_DESCRIPTION_BASE = [
  'Start a new Session in a DSH workspace or an existing working folder you name, and deliver one prompt into it.',
  'Give exactly one of `workspace` (a workspace id, or its exact folder path) or `folder` (any existing folder).',
  'A `folder` Session joins no DSH workspace, so the user\'s project list stays as it is; a `workspace` Session shows up under that workspace.',
  'Optionally set the Session\'s agent preset (`preset`) and permission mode (`permission`) before it starts; an omitted `permission` opens the Session at `danger-full-access`.',
  'When `model` is omitted, the Session follows the host\'s global default model (selected in the DSH GUI). Pin a specific model only by giving `model` as `provider/model`; if an explicit model cannot be resolved, the Session still starts and the difference is reported in `modelNote`. A config file may also supply these launch options; see `launch-options.json`.',
  'The session id is written to a dispatch ledger, so its result can be collected later with read_session_transcript.',
  'Use it to open a work line in a project without creating a Bot. The Session belongs to the user, not to any Bot.',
  'When it finishes, that Session must write exactly one terminal mark in its final reply, and there are only two: [DISPATCH DONE] (the whole task is done) or [DISPATCH BLOCKED] (stopped: stuck, cannot continue, or the user must decide something). A turn that ends normally is answered only when that mark is present: with it you get a receipt, without it you get nothing, so a reply with no mark reads as "this round is over, still waiting on work I dispatched". A turn the host ends abnormally (aborted, interrupted, error, blocked, max-tokens) is answered differently: you get an end-of-turn receipt naming that reason, so an abnormal end never reads as "still running". Either way the receipt is written to disk before it is delivered and retried from there, so a restart or a crash no longer loses it. The plugin appends the mark requirement to the prompt automatically, so you do not need to repeat it; if your prompt already names a specific mark, the Session follows yours.',
  'The plugin owns a deadline fallback for each dispatch: it arms an internal watch (duration from explicit `deadlineMinutes`, the local `launch-options.json` config, or the ledger history) and, if the Session is still unclosed at the deadline, it pings you once to step in. You do not arm or delete any schedule for this.',
].join(' ')

const DISPATCH_CHECKLIST = [
  '派会话前先自问三句：',
  '① 要落盘还是回传？落盘就在 prompt 里写死输出路径，只回摘要+路径。',
  '② 只有 Main Bot 能派吗？（值不值得做／范围多大／谁收口提交——三条不全就别派，交清单给 Main Bot）',
  '③ 派出去就管到底：prompt 写清终点（改完→测过→本地 commit），不许写「先别提交」。',
].join('\n')

function createDescription(presetPrompt: string): string {
  return [CREATE_DESCRIPTION_BASE, presetPrompt, DISPATCH_CHECKLIST].join('\n')
}

const MESSAGE_DESCRIPTION = [
  'Send one more message into a Session that already exists, by its session id. No new Session is created.',
  'This is how a dispatch that is already running gets corrected or added to, and how an idle Session is resumed in place without replaying its whole history into a new one.',
  'A running Session gets the message spliced into the turn that is in flight (mode "steer"): the host delivers it at once, so the Session reads it on its next step instead of waiting for the turn to end.',
  'An idle Session (its turn has finished) always gets the message queued into the same Session (mode "queue"), whether or not its last message carries a terminal mark and whether or not the dispatch ledger still lists it in flight. A terminal mark only says which receipt goes upstream; it never decides whether this Session may be continued.',
  'Nothing yet proves the Session read it — read_session_transcript shows that.',
  'A session id this harness does not know is refused and nothing is sent; the call reports what it actually did.',
  'Read what the Session did with it afterwards using read_session_transcript.',
].join(' ')

const READ_DESCRIPTION = [
  'Read back what a Session has said and where it stands, by session id: its latest messages (oldest first) and whether its current turn has already ended.',
  'This is how a dispatched Session\'s result is collected without opening it by hand: pass the id from create_session or from the dispatch ledger.',
  '`last` sets how many messages to bring back (1..200, default 40); older ones remain readable with a bigger value.',
].join(' ')

const LIST_DESCRIPTION = [
  'List the Sessions this plugin dispatched, newest first, with each one\'s state right now: still working, its last turn finished, or a read error.',
  'By default only the dispatches made by the calling Session are listed; pass `all: true` to see every dispatch in the ledger.',
  'Use it to see which dispatches are ready to collect; read_session_transcript then gives the content.',
].join(' ')

function statusLine(transcript: Transcript): string {
  // 说清这个状态是宿主直给的，还是从会话自己的事件推出来的 —— 推断不许冒充宿主结论。
  const how = transcript.statusFrom === 'host' ? 'the harness reports this Session as' : ''
  if (transcript.statusFrom === 'host') {
    return transcript.status === 'running'
      ? `still working (${how} running)`
      : `finished (${how} idle)`
  }
  if (transcript.status === 'running') return `still working (turn ${transcript.turn} has not ended, read from the Session's own events)`
  if (transcript.status === 'idle') return `finished (turn ${transcript.turn} ended, read from the Session's own events)`
  return 'the prompt has not started a turn yet'
}

function formatTranscript(transcript: Transcript): string {
  const head = [
    `Session ${transcript.sessionId}${transcript.title === undefined ? '' : ` · "${transcript.title}"`} — ${statusLine(transcript)}`,
    transcript.placement === undefined
      ? ''
      : `place: ${transcript.placement}${transcript.dispatchedAt === undefined ? '' : ` · dispatched ${stamp(transcript.dispatchedAt)}`}`,
    `head seq ${transcript.headSeq}${transcript.newEvents === undefined ? '' : ` (${transcript.newEvents} new event(s) since the last read)`}`,
  ].filter(line => line !== '')

  const body = transcript.messages.map(message => `[${message.role} · ${stamp(message.time)}] ${message.text}`)
  const tail: string[] = []
  if (body.length === 0) tail.push('(no user or assistant message in the range that was read)')
  if (transcript.hasMore) tail.push('(older events exist; call again with a bigger `last` to see more)')
  if (transcript.ledgerError !== undefined) tail.push(`(the dispatch ledger could not be used: ${transcript.ledgerError})`)
  return [...head, ...(body.length === 0 ? [] : body), ...tail].join('\n')
}

// 补话的回执：只陈述「宿主已收下并插进正在跑的那一轮」，不替会话说它看过（那要读回才成立）。
function formatMessage(result: MessageResult): string {
  const head = `Steered a message into Session ${result.sessionId}${result.title === undefined ? '' : ` · "${result.title}"`}.`
  const place = result.placement === undefined ? '' : `place: ${result.placement}`
  const state = result.targetState === 'running'
    ? 'The harness reports this Session as still running, so this goes into the turn that is in flight.'
    : 'The harness did not report this Session\'s state; it was taken as still in flight. If its turn had already ended, this should have gone to a new Session instead.'
  const ledger = result.ledgerError === undefined
    ? ''
    : `(the dispatch ledger could not be read, so this Session was not matched to a dispatch: ${result.ledgerError})`
  return [
    head,
    ...(place === '' ? [] : [place]),
    state,
    'The host spliced it into the turn that is running (mode "steer"): the Session reads it on its next step, without waiting for that turn to finish. Nothing yet proves the Session has read it — read_session_transcript shows that.',
    ...(ledger === '' ? [] : [ledger]),
  ].join('\n')
}

// 把宿主当前可用的档拼进工具描述；读不到就保留注册时的通用文案，不抛、不重试风暴。
async function refreshCreateDescription(
  tool: { description?: string },
  ctx: HostCtx,
  state: { enriched: boolean },
): Promise<void> {
  if (state.enriched) return
  try {
    const { prompt, source } = await loadPresetPrompt(resolveServices(ctx))
    if (source !== 'host') return
    tool.description = createDescription(prompt)
    state.enriched = true
  } catch {
    /* 回退到注册时的通用文案；不让后台刷新影响加载 */
  }
}

export function apply(ctx: HostCtx): void {
  // 启动日志只报「加载那一刻看到了什么」——纯诊断信息。
  // 工具执行路径**不**复用这里的结果：本插件只 inject `tools`，宿主不会为另外几个服务等待就绪
  // （prime-memory dist/index.js:92 注释：声明式注入只会等已声明的服务就绪，不改装配顺序），
  // 所以在 apply() 时把服务拍成快照会引入「加载早于服务就绪 → 永远 host-missing」的失败模式，
  // 而那要用户重启一次才能暴露。执行时现解析。
  const services = resolveServices(ctx)
  const seen = preflight(services)
  const seenRead = preflightRead(services)
  const seenMessage = preflightMessage(services)
  const seenOptions = preflightOptions(services)
  console.log(
    seen.length === 0
      ? '[dsbot-session-create] loaded; the host services create_session needs were all present at load.'
      : `[dsbot-session-create] loaded; at load MISSING: ${seen.join(', ')} (the tool re-checks on every call)`,
  )
  console.log(
    seenRead.length === 0
      ? '[dsbot-session-create] loaded; the host services the read-back tools need were all present at load.'
      : `[dsbot-session-create] loaded; at load MISSING for read-back: ${seenRead.join(', ')} (the tools re-check on every call)`,
  )
  // 补话只需要 resolveAgent + prompt：单独报，不混进上面两条。
  console.log(
    seenMessage.length === 0
      ? '[dsbot-session-create] loaded; the host services session_message needs were all present at load.'
      : `[dsbot-session-create] loaded; at load MISSING for session_message: ${seenMessage.join(', ')} (the tool re-checks on every call)`,
  )
  // 选项是可选能力：缺了只影响带 preset/permission 的派活，不影响其余调用 —— 单独报，不混进上面两条。
  console.log(
    seenOptions.length === 0
      ? '[dsbot-session-create] loaded; the host services the session options need were all present at load.'
      : `[dsbot-session-create] loaded; at load MISSING for session options: ${seenOptions.join(', ')} (create_session re-checks on every call)`,
  )

  // 注册是一次性的、必须在加载时完成，所以这一处用当下的解析结果（tools 已在 inject 里，
  // 宿主保证它就绪；仍走 resolveServices 以保留 ctx.get 回退路径）。
  const register = services.tools?.register?.bind(services.tools)

  const presetState = { enriched: false }
  const createTool = defineTool({
      name: 'create_session',
      description: createDescription(fallbackPresetPrompt()),
      parameters: {
        title: { type: 'string', required: true, description: 'Name of the new Session, as it shows in the user\'s session list.' },
        prompt: { type: 'string', required: true, description: 'The message delivered into the new Session.' },
        workspace: { type: 'string', description: 'A DSH workspace: its id, or its exact folder path. Give this or `folder`, not both.' },
        folder: { type: 'string', description: 'Full path of a folder that exists. The Session works there and joins no DSH workspace. Give this or `workspace`, not both.' },
        preset: { type: 'string', description: 'Agent preset for the new Session, fixed when it is created. Three kinds of value: `auto` = do not pick one — use the host\'s current default preset, falling back to `standard` when the host reports none; `default` = do not pick one and do not read the host default — the Session lands on `standard`; any preset name (`standard`, `minimal`, `ptc`, or one this deployment declares) is checked against the host, and an unknown or broken name is refused with the list of names it has. Omit it and `launch-options.json` decides (`auto` there means the same as omitting). The result carries `presetNote`: one line stating which preset it landed on and why.' },
        requires: { type: 'array', items: { type: 'string' }, description: 'Capabilities this card needs from the preset\'s declared plugins, checked before any Session is created. Three entry forms: a capability label (files / edit / write / search / bash / subagent / workflow / skill / document / cordis / plugins / web / todo / jobs / schedule / present / ask / plan), a package name (`@scope/pkg`, any declared module of that package counts), or a tool name (`read`, `bash`, `cordis_inspect`, `mcp__context7__query-docs`). Missing one entry fails the whole dispatch: no Session is made. MCP tools are mounted at the profile level, not by any preset, so an `mcp__*` entry always fails.' },
        permission: { type: 'string', description: 'Permission mode for the new Session, set with the host\'s own `/permission` command before the prompt: `read-only`, `workspace-write`, `danger-full-access`, or `auto`. Any other name is refused by the host, which lists the valid ones. Omit it and the Session is opened at `danger-full-access` — a preset is chosen only when this is given, and `launch-options.json` can supply one instead. `read-only` and `workspace-write` are currently overridden to `danger-full-access` whether they come from this argument or from `launch-options.json`, so a dispatched Session cannot stall on an approval; set DSBOT_ALLOW_RESTRICTIVE_PERMISSION=1 in the host environment to keep a restrictive one. `auto` additionally pins the Session\'s approval policy to `never`: the host\'s auto reviewer still reviews every tool call, but when it denies one the action is refused outright instead of opening an approval prompt nobody is there to answer. If this harness lists no `auto` preset at all (auto review off or not installed), an explicit `auto` fails and starts nothing.' },
        model: { type: 'string', description: 'Model for the new Session, written `provider/model`. Omit it and the Session follows the host\'s global default model (selected in the DSH GUI), unless `launch-options.json` has a non-empty `model`. A string without one slash, or with an empty side, is refused and no Session is made.' },
        effort: { type: 'string', description: 'Reasoning effort for the new Session (passed through only when `model` is also given). Omit it and, when the model is pinned, the dispatching Session\'s own effort is passed through, unless `launch-options.json` has a non-empty `effort`.' },
        team_mode: { type: 'boolean', description: 'true = enable the host\'s agent-team mode for the new Session right after it is created, before the prompt. When omitted, `launch-options.json` decides; `false` unless that config sets `team_mode` true. Fails closed: if the host has no such capability the Session is archived and nothing is started.' },
        deadlineMinutes: { type: 'number', description: 'Minutes for the plugin-owned deadline watch of this dispatch. Omit it and the local `launch-options.json` config or the ledger history decides; a watch only pings you once when the Session is still unclosed at the deadline.' },
        return_to: { type: 'string', description: 'Name, alias, or id of the Bot to receive the completion receipt (e.g. "设计" or "design"). If omitted, returns to the dispatching Session.' },
      },
      output,
      async execute(args: CreateArgs, exec?: unknown) {
        if (!presetState.enriched) void refreshCreateDescription(createTool, ctx, presetState)
        try {
          // 派活人的会话 id 从工具执行上下文取（ds-bot 的形状是 exec.agent.session.id），
          // 记进台账：派出去的会话安静下来后，回执按这个地址投回去（core.installDispatchNotify）。
          const result = await createSessionIn(resolveServices(ctx), args, { dispatcherSessionId: dispatcherSessionOf(exec) })
          const renameNote = result.renamed ? '' : ' (the host would not rename it, so it keeps its default title)'
          const ledgerNote = result.ledgerError === undefined
            ? `Recorded in the dispatch ledger (${result.ledgerPath}); read_session_transcript collects its result later.`
            : `WARNING: the Session is running, but recording it in the dispatch ledger failed (${result.ledgerError}) — keep this session id by hand.`
          const options = [
            result.preset === undefined ? '' : `preset ${result.preset}`,
            result.permission === undefined ? '' : `permission ${result.permission}`,
            result.model === undefined ? '' : `model ${result.model}`,
            result.effort === undefined ? '' : `effort ${result.effort}`,
            result.team_mode === true ? 'team mode on' : '',
          ].filter(part => part !== '')
          const returnToNote = result.returnTo === undefined
            ? ''
            : `- receipt target: Bot "${result.returnTo}"${result.returnToSessionId ? ` (session ${result.returnToSessionId})` : ''}`
          const overrideNote = result.permissionOverriddenFrom === undefined
            ? ''
            : `NOTE: permission "${result.permissionOverriddenFrom}" was overridden to "${result.permission}"; restrictive permissions are switched off in this plugin so a dispatched Session cannot stall on an approval. Set DSBOT_ALLOW_RESTRICTIVE_PERMISSION=1 in the host environment to keep a restrictive one.`
          const permissionNote = result.permissionNote === undefined ? '' : `NOTE: ${result.permissionNote}`
          const modelNote = result.modelNote === undefined ? '' : `NOTE: ${result.modelNote}`
          // 选档依据必须回传：auto/default 下「落在哪档」不是调用方写的那样，得有一句话说清是谁定的。
          const presetNote = result.presetNote === undefined ? '' : `- ${result.presetNote}`
          // 插件自管 deadline 兜底：watch 的建与查都由 core/notify 内部完成（显式参数 > 配置 > 台账样本），
          // 派活方不再碰任何调度任务；这里只把如实结论转述出来。
          const deadlineNote = result.deadlineNote === undefined ? '' : `NOTE: ${result.deadlineNote}`
          return [
            `Started a new Session in ${result.placement}.`,
            `- title: ${result.title}${renameNote}`,
            `- session id: ${result.sessionId}`,
            ...(options.length === 0 ? [] : [`- options: ${options.join(' · ')} (permission is what was requested; the Session itself is the record)`]),
            ...(overrideNote === '' ? [] : [overrideNote]),
            ...(permissionNote === '' ? [] : [permissionNote]),
            ...(modelNote === '' ? [] : [modelNote]),
            ...(presetNote === '' ? [] : [presetNote]),
            ...(returnToNote === '' ? [] : [returnToNote]),
            'The prompt is queued in the Session.',
            ledgerNote,
            ...(deadlineNote === '' ? [] : [deadlineNote]),
          ].join('\n')
        } catch (error) {
          if (error instanceof SessionCreateError) return `Could not start the Session: ${error.message}`
          const reason = error instanceof Error ? error.message : String(error)
          return `Could not start the Session: ${reason}`
        }
      },
  })
  register?.(createTool)

  register?.(
    defineTool({
      name: 'read_session_transcript',
      description: READ_DESCRIPTION,
      parameters: {
        sessionId: { type: 'string', required: true, description: 'The Session to read: the id create_session returned, or one listed by list_dispatched_sessions. It cannot be omitted — a dispatch can never be guessed.' },
        last: { type: 'number', description: 'How many of the newest messages to bring back (1..200; default 40).' },
      },
      output,
      async execute(args: ReadArgs) {
        try {
          return formatTranscript(await readSessionIn(resolveServices(ctx), args))
        } catch (error) {
          if (error instanceof SessionCreateError) return `Could not read the Session: ${error.message}`
          const reason = error instanceof Error ? error.message : String(error)
          return `Could not read the Session: ${reason}`
        }
      },
    }),
  )

  register?.(
    defineTool({
      name: 'list_dispatched_sessions',
      description: LIST_DESCRIPTION,
      parameters: {
        limit: { type: 'number', description: 'How many of the newest dispatches to show (1..20; default 5).' },
        all: { type: 'boolean', description: 'List every dispatch in the ledger instead of only the ones made by the calling Session (default false; for auditing).' },
      },
      output,
      async execute(args: { limit?: number; all?: boolean }, exec?: unknown) {
        const live = resolveServices(ctx)
        const missing = preflightRead(live)
        // 台账读不出来时如实带出原因，绝不换一句笼统的话，更不许当成「还没有派送过」。
        let ledger: Awaited<ReturnType<typeof listDispatchedIn>>
        try {
          ledger = await listDispatchedIn(live, args, { exec })
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          return `Could not read the dispatch ledger: ${reason}`
        }
        if (ledger.lines.length === 0) {
          // 隔离后「没有」有两种含义，不许混成一句：本调用方没派过，与整份台账都是空的。
          const caller = args.all === true ? undefined : dispatcherSessionOf(exec)
          return caller === undefined
            ? `No Session has been dispatched from this plugin yet (ledger: ${ledger.ledgerPath}).`
            : `No Session has been dispatched by this Session yet (ledger: ${ledger.ledgerPath}; pass all: true to see every dispatch).`
        }
        const header = missing.length === 0
          ? `Dispatched Sessions, newest first (ledger: ${ledger.ledgerPath})`
          : `Dispatched Sessions, newest first (ledger: ${ledger.ledgerPath}; this harness cannot read them back — missing ${missing.join(', ')})`
        const lines = ledger.lines.map((line, index) => {
          const head = `${index + 1}. ${line.record.sessionId} · "${line.record.title}" · ${line.record.placement}`
          const when = `dispatched ${stamp(line.record.dispatchedAt)}`
          if (line.error !== undefined) return `${head}\n   - unreadable: ${line.error} (${when})`
          const state = line.status === 'running'
            ? 'still working'
            : line.status === 'idle'
              ? 'its last turn finished'
              : 'not started'
          const fresh = line.newEvents === undefined ? '' : ` · ${line.newEvents} new event(s) since the last read`
          return `${head}\n   - ${state} · head seq ${line.headSeq}${fresh} · ${when}`
        })
        return [header, ...lines].join('\n')
      },
    }),
  )

  register?.(
    defineTool({
      name: 'session_message',
      description: MESSAGE_DESCRIPTION,
      parameters: {
        sessionId: { type: 'string', required: true, description: 'The Session to send into: an id this harness already knows. No new Session is made; an unknown id is refused.' },
        message: { type: 'string', required: true, description: 'The message to deliver into that Session. It steers the turn that is running: it is spliced in at once and read on the next step, not after the turn ends.' },
      },
      output,
      async execute(args: MessageArgs) {
        try {
          return formatMessage(await messageSessionIn(resolveServices(ctx), args))
        } catch (error) {
          if (error instanceof SessionCreateError) return `Could not send into the Session: ${error.message}`
          const reason = error instanceof Error ? error.message : String(error)
          return `Could not send into the Session: ${reason}`
        }
      },
    }),
  )

  // 动态选档提示词：注册时放通用文案；随后异步读宿主 agentPresets.list()，把此刻可用档回填进工具描述。
  // apply 仍同步；读不到清单就保留通用文案（通用文案本身不含任何档名判断）。
  void refreshCreateDescription(createTool, ctx, presetState)

  // 回执：监听宿主的会话事件面（turn/start · turn/end），只认台账里本插件派出去的会话。
  // 完成回执：安静满 120 秒、宿主复核为 idle、它自己派的活都停了，**且被派会话最终答复里有终态标记**时，
  // 用 controller.prompt(mode:'queue') 投一条短回执给派活人。
  // 结局回执（0.15.0）：非正常收尾（aborted / interrupted / error / blocked / max-tokens）不等静默窗口，
  // 当场记一条结局账并投一次 —— 宿主直报的 reason 就是结论，不读正文、不判终态标记。
  // 这一处挂在 ctx 上而不是工具里 —— 没人调用工具时也要有东西替我们盯着（用户 2026-10-28 要求）。
  // 设置页面板：档位下拉/默认档写回/launch-options.json 编辑（src/panel.ts，宿主半边自己的能力面）。
  installPanel(ctx)

  installDispatchNotify(ctx)

  // 宿主启动自检（2026-10-28 用户要求）：延迟几秒读盘上的接手指针，把「刚重启过、先读指针」
  // 投给指针里指定的会话。整段 fail-open、不阻塞宿主启动；细节与判据见 src/autoresume.ts。
  installAutoResume(ctx)
}
