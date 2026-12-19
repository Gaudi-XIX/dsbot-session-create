// 客户端半边入口。宿主客户端模块系统按 exports["./client"] 加载 dist/client.js，
// 由 window.__ModuleLoader__ 交给 factory；本文件导出 name / inject / apply 三键。
//
// 槽位注册全程 try/catch：宿主没有 slots 服务、没有该槽位、注册抛错，都只跳过这一条，
// 另一条与插件其余部分照常（design 问 6 的降级面）。
import { renderSeat } from './config-form'

export const name = 'dsbot-session-create'

export const inject = ['slots']

const LOCALE = 'dsbot-session-create'

const BUNDLE_SLOT = 'plugins.bundle.config'
const ROW_SLOT = 'plugins.row.config'

/** 包详情页的槽位 key 是裸包名；插件列表行的 key 是 `<包名>#<row id>`。 */
const BUNDLE_KEY = 'dsbot-session-create'
const ROW_KEY = 'dsbot-session-create#dsbot-session-create'

type SlotsLike = {
  inject?: (slotName: string, register: () => unknown) => unknown
  register?: (definition: { name: string; key: string; locale: string }, component: unknown) => unknown
}

function warn(message: unknown, error: unknown): void {
  try {
    console.warn('[dsbot-session-create] ' + message, error)
  } catch {
    /* 宿主 console 不可用时静默 */
  }
}

function registerSlot(ctx: { slots?: SlotsLike } | null | undefined, slotName: string, key: string): void {
  try {
    const slots = ctx?.slots
    if (slots === null || slots === undefined) return
    if (typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
    slots.inject(slotName, () => slots.register?.({ name: slotName, key, locale: LOCALE }, renderSeat))
  } catch (error) {
    // 宿主不认识这个槽位时，注册抛错不能带走另一条注册。
    warn('槽位注册跳过 ' + slotName, error)
  }
}

function registerAll(ctx: { slots?: SlotsLike } | null | undefined): void {
  registerSlot(ctx, BUNDLE_SLOT, BUNDLE_KEY)
  registerSlot(ctx, ROW_SLOT, ROW_KEY)
}

export function apply(ctx: ClientContext | null | undefined): void {
  if (ctx === null || ctx === undefined) return
  try {
    if (typeof ctx.inject !== 'function') return
    ctx.inject(['slots'], (scoped?: { slots?: SlotsLike } | null) => {
      try {
        registerAll(scoped ?? ctx)
      } catch (error) {
        warn('配置表单注册失败', error)
      }
    })
  } catch (error) {
    warn('槽位依赖不可用，配置表单不注册', error)
  }
}

type ClientContext = {
  inject?: (names: string[], callback: (scoped?: { slots?: SlotsLike } | null) => void) => unknown
  slots?: SlotsLike
}
