/**
 * 用量提醒状态机（纯逻辑，无 React / DOM 依赖，可单测）。
 *
 * 悬浮球冒出的用量 toast 只有三种事件，**每个条目在每个额度窗口内各至多一次**，
 * 触发即记账，所以不管点不点 ✕ 都不会再弹：
 * - `low`：剩余首次低于 10%（已用 > 90%）；
 * - `exhausted`：额度用完（已用 ≥ 100%）——比见底严重一级，所以见底提醒过之后
 *   仍会再提醒这一次，之后保持安静；
 * - `refreshed`：之前提醒过的条目额度回来了（窗口翻页，或同一窗口内持续回升），
 *   只对提醒过的条目弹。
 *
 * ## 为什么提醒记录「按窗口记账、同一窗口内只增不删」
 *
 * 旧实现把「读数比阈值低 10 个百分点以上」当成「额度充值/重置了」并清掉提醒记录。
 * 但上游会给出**假低值**。用真实历史回放（`$DSH_HOME/dsh-quota/history.json`）：
 * `magpie#devin::7 天窗口` 在 86% 与 0% 之间来回横跳（单次假 0 最长持续约 55 分钟），
 * `magpie#workbuddy::Credits` 在 100% 与 12% 之间横跳——7 天窗口不可能 5 分钟内
 * 86% → 0% → 86%。于是每横跳一轮就「清记录 → 重新弹一次」：仅 11-27 上午，10 分钟
 * 粒度的回放就有 36 次弹窗，其中一个条目 12 次（客户端每 60 秒轮询，实际更多）。
 *
 * 现在：
 * 1. **同一窗口内读数回落不清记录。**「同一窗口」= `resetAt` 在 5 分钟容差内相同；
 *    另外，只要**已提醒过的那个窗口还没到重置时间**，读数就一律压住——哪怕上游
 *    这一轮给的 `resetAt` 变了（切到另一个账号 / 抖动）：一个没结束的窗口不可能
 *    已经被刷新。
 * 2. **窗口翻页才算额度回来。** 已提醒的窗口都过了重置时间、且读数回到恢复线以下
 *    → 弹一次 `refreshed` 并释放旧记录（下一次见底/用完可以再提醒）。
 * 3. **同一窗口内回升要持续 {@link RECOVER_CONFIRM_MS} 才确认**（充值，或没有
 *    `resetAt` 的条目）。中途读数回到下跌前的水平附近，就是假低值回弹，计时作废。
 * 4. 条目暂时消失不清记录（网关偶发一轮空）；`resetAt` 抖动按容差判同一窗口。
 *
 * 状态由调用方持久化（localStorage），因此刷新页面不会重新弹一遍。
 * evaluateUsageAlerts 是纯函数：不改传入参数，返回新 state。
 * @module dsh-quota/client/usage-alerts
 */

import type { TFn } from './locale.ts'

/** 用量提醒的三类事件（见模块说明）。 */
export type UsageAlertKind = 'low' | 'exhausted' | 'refreshed'

/** 一条从悬浮球冒出的用量提醒 toast。 */
export interface UsageAlert {
  /** `${providerId}::${itemLabel}`。 */
  key: string
  kind: UsageAlertKind
  providerId: string
  providerLabel: string
  itemLabel: string
  /** 触发时的已用百分比。 */
  percent?: number
  /** 触发时条目的额度窗口标识（用完的 toast 用它显示重置时间）。 */
  resetAt?: string
  /** 触发时间戳（controller 记录，用于可见列表的自动收起）。 */
  at?: number
}

/** evaluate 入参里每个平台的形状（PanelProvider 的结构子集）。 */
export interface UsageAlertProvider {
  id: string
  label: string
  status: string
  items: Array<{ label: string; percent?: number; resetAt?: string }>
}

/** 一个条目的提醒标记：按额度窗口标识记「这个窗口里已经提醒过」。 */
export interface UsageAlertMarks {
  /** 提醒过「见底」的窗口（用完时同时记入——用完比见底严重，之后不再单独提醒见底）。 */
  low: Set<string>
  /** 提醒过「用完」的窗口。 */
  exhausted: Set<string>
  /** 提醒过「已刷新」的窗口（该窗口内再次见底/用完时消耗掉）。 */
  refreshed: Set<string>
}

/** 同一窗口内额度回升的确认计时。 */
export interface UsageRecovery {
  /** 连续回升的起始时间。 */
  since: number
  /** 回升时的窗口标识。 */
  windowId: string
  /** 回升前一轮的读数：读数回到它附近即判为上游假低值回弹。 */
  preDrop: number | undefined
}

/** 用量提醒状态机的内存态（由调用方持有并持久化，evaluate 返回新实例）。 */
export interface UsageAlertState {
  /** key → 提醒标记。 */
  marks: Map<string, UsageAlertMarks>
  /** key → 回升确认计时（见 {@link RECOVER_CONFIRM_MS}）。 */
  recovering: Map<string, UsageRecovery>
  /** key → 最近一次读数（纯记账，条目消失时清理）。 */
  lastPercent: Map<string, number>
}

/**
 * 「见底」提醒线：剩余低于 10%（已用 > 90%）才提醒。
 * 配了更高的 `alertPercent`（红点阈值）时以它为准——只会更晚，绝不会早于剩余 10%。
 */
export const LOW_REMAINING_PERCENT = 10

/** 已用达到这个百分比视为「用完」。 */
export const EXHAUSTED_PERCENT = 100

/**
 * 恢复线：已用跌到 `见底线 - THRESHOLD_RECOVER_MARGIN`（默认 80%）以下才算
 * 「额度回来了」。`alerts.ts` 的红点已读保留与此同口径。
 */
export const THRESHOLD_RECOVER_MARGIN = 10

/**
 * 两个 `resetAt` 相差多少以内算同一个窗口。
 *
 * 上游的 `resetsAt` 每次读都会被重新算一遍，抖动实测存在（同一张 Codex 30 天
 * 窗口秒位 `:11` / `:12` 交替，智谱毫秒位 `.998` / `.999` 交替）。取 5 分钟：比抖动
 * 大方得多，又远小于最短的真实额度窗口，不会把相邻两个窗口误并成一个。
 */
export const WINDOW_SAME_MS = 5 * 60 * 1000

/**
 * 同一窗口内读数回升要**连续**持续这么久，才确认是充值/重置，释放提醒记录。
 *
 * 为什么是小时级：假低值不是只闪一轮。真实历史里 `magpie#devin::7 天窗口` 的
 * 单次假 0 持续 17～55 分钟后才弹回 86%（10 分钟采样下的下界），所以「连续两轮
 * 都低」根本挡不住。只有窗口翻页（`resetAt` 过了重置时间）才即时确认；同窗口内
 * 的回升（充值，或没有 `resetAt` 的条目）宁可晚几小时确认，也不能把假低值当成
 * 「额度回来了」再弹一轮。
 */
export const RECOVER_CONFIRM_MS = 3 * 60 * 60 * 1000

/**
 * 回弹容差：回升计时期间，读数回到 `preDrop - SNAP_BACK_TOLERANCE_PERCENT` 以上
 * 就是回到了下跌前的水平——真实额度从 0 涨不回原值，这是上游假低值回来了，计时作废。
 */
export const SNAP_BACK_TOLERANCE_PERCENT = 3

/**
 * 「已提醒窗口尚未结束」的保护上限：重置时间距今超过这个时长的窗口不参与保护，
 * 万一上游给出离谱的 `resetAt`（比如把订阅到期日当成窗口），记录也不会永不释放。
 * 最长的常见额度窗口是月额度。
 */
export const MAX_WINDOW_MS = 40 * 24 * 60 * 60 * 1000

/** 已结束窗口的提醒标记保留时长，超过后修剪（控制状态体积）。 */
export const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000

/** 用量提醒 toast 的自动收起时长（关掉或收起都不会重弹：记录在触发时就已记账）。 */
export const TOAST_VISIBLE_MS = 10 * 60 * 1000

/** 见底线：剩余 10%，或更高的 `alertPercent`。 */
export function lowLineFor(alertPercent: number): number {
  const base = 100 - LOW_REMAINING_PERCENT
  return Number.isFinite(alertPercent) ? Math.min(EXHAUSTED_PERCENT, Math.max(base, alertPercent)) : base
}

/** 窗口标识：条目的 resetAt（同一窗口内不变、跨窗口必变），缺省 'static'。 */
function windowIdOf(item: { resetAt?: string }): string {
  return item.resetAt ? item.resetAt : 'static'
}

/** 解析窗口标识里的时间；'static' / 认不出的字符串返回 undefined。 */
function windowTimeOf(id: string): number | undefined {
  const t = Date.parse(id)
  return Number.isNaN(t) ? undefined : t
}

/**
 * 两个窗口标识是否指向**同一个**额度窗口。
 *
 * 字符串全等的判定会被上游的抖动击穿（同一窗口 `…:11` → `…:12` 就被当成新窗口），
 * 所以对可解析成时间的两端按 {@link WINDOW_SAME_MS} 容差比较；不可解析的
 * （'static' 或裸名字）退回全等。
 * @param a - 已记录的窗口标识。
 * @param b - 本轮观测到的窗口标识。
 * @returns 是否同一窗口。
 */
export function sameWindow(a: string | undefined, b: string | undefined): boolean {
  const ia = a ?? 'static'
  const ib = b ?? 'static'
  if (ia === ib) return true
  const ta = windowTimeOf(ia)
  const tb = windowTimeOf(ib)
  if (ta === undefined || tb === undefined) return false
  return Math.abs(ta - tb) <= WINDOW_SAME_MS
}

/**
 * True when a valid future `resetAt` arrives before or at `etaMinutes`: the window
 * resets first, so a depletion countdown for it would be false. (Panel display only —
 * usage toasts no longer key off ETA.)
 * @param etaMinutes - Estimated minutes until depletion.
 * @param resetAt - The window's reset time, if known.
 * @param now - Current time (ms).
 * @returns Whether the reset comes first.
 */
export function willResetBeforeEta(etaMinutes: number, resetAt: string | undefined, now: number): boolean {
  if (!resetAt) return false
  const resetMs = Date.parse(resetAt)
  if (!Number.isFinite(resetMs) || resetMs <= now) return false
  return etaMinutes * 60000 >= resetMs - now
}

/** 该窗口标识是否仍未结束：重置时间在未来，且没有离谱到不可信。 */
function windowStillActive(id: string, now: number): boolean {
  const t = windowTimeOf(id)
  if (t === undefined) return false // 'static' / 认不出：没有结束时间可依
  return t > now && t - now <= MAX_WINDOW_MS
}

/** 这组窗口标记里是否有**同一个**窗口（含容差）。 */
function holdsSame(ids: Iterable<string>, windowId: string): boolean {
  for (const id of ids) if (sameWindow(id, windowId)) return true
  return false
}

/** 这组窗口标记里是否有尚未结束的窗口。 */
function holdsActive(ids: Iterable<string>, now: number): boolean {
  for (const id of ids) if (windowStillActive(id, now)) return true
  return false
}

/** 丢掉与 `windowId` 同一个窗口的标记。 */
function dropSame(ids: Set<string>, windowId: string): void {
  for (const id of [...ids]) if (sameWindow(id, windowId)) ids.delete(id)
}

/** 新建一份空白用量提醒状态。 */
export function createUsageAlertState(): UsageAlertState {
  return { marks: new Map(), recovering: new Map(), lastPercent: new Map() }
}

/** 复制一份标记（Set 也要复制，保证 evaluate 不改传入的 state）。 */
function cloneMarks(m: UsageAlertMarks): UsageAlertMarks {
  return { low: new Set(m.low), exhausted: new Set(m.exhausted), refreshed: new Set(m.refreshed) }
}

function isEmptyMarks(m: UsageAlertMarks): boolean {
  return m.low.size === 0 && m.exhausted.size === 0 && m.refreshed.size === 0
}

/** 修剪结束很久的窗口标记，控制状态体积。 */
function pruneMarks(m: UsageAlertMarks, now: number): void {
  for (const ids of [m.low, m.exhausted, m.refreshed]) {
    for (const id of [...ids]) {
      const t = windowTimeOf(id)
      if (t !== undefined && t < now - PRUNE_AFTER_MS) ids.delete(id)
    }
  }
}

/**
 * 按最新平台行评估用量提醒（纯函数：不改 providers / state）。
 * 只返回**本轮新触发**的提醒；可见列表的保留/收起由调用方用
 * {@link mergeUsageToasts} 管理（提醒记录已记账，同一窗口不会再次触发）。
 * @param providers - 最新平台行（只有 status === 'ok' 的参与评估）。
 * @param alertPercent - 红点的用量占比阈值；高于 90 时把见底提醒线一起推后。
 * @param state - 上一轮的状态机。
 * @param now - 当前时间（毫秒），判定窗口是否已过重置时间。
 * @returns 本轮新触发的提醒 + 推进后的新 state。
 */
export function evaluateUsageAlerts(
  providers: UsageAlertProvider[],
  alertPercent: number,
  state: UsageAlertState,
  now: number = Date.now(),
): { alerts: UsageAlert[]; state: UsageAlertState } {
  const marks = new Map<string, UsageAlertMarks>()
  for (const [key, m] of state.marks) marks.set(key, cloneMarks(m))
  const recovering = new Map(state.recovering)
  const lastPercent = new Map(state.lastPercent)
  const alerts: UsageAlert[] = []
  const seen = new Set<string>()
  const lowLine = lowLineFor(alertPercent)
  const recoverLine = lowLine - THRESHOLD_RECOVER_MARGIN

  for (const p of providers) {
    if (p.status !== 'ok') continue // 查询失败的平台数据不可信，不评估
    for (const item of p.items) {
      const key = `${p.id}::${item.label}`
      seen.add(key)
      if (item.percent === undefined || !Number.isFinite(item.percent)) continue
      const pct = item.percent
      const windowId = windowIdOf(item)
      const prev = lastPercent.get(key)
      const m = marks.get(key) ?? { low: new Set<string>(), exhausted: new Set<string>(), refreshed: new Set<string>() }
      marks.set(key, m)
      pruneMarks(m, now)
      const alerted = m.low.size > 0 || m.exhausted.size > 0
      // 「这个窗口已经提醒过」：同一个窗口（含容差），或某个已提醒的窗口还没到重置时间。
      const announced = holdsSame(m.low, windowId) || holdsSame(m.exhausted, windowId)
        || holdsActive(m.low, now) || holdsActive(m.exhausted, now)

      // ── 额度回升 ────────────────────────────────────────────────────────
      let rec = recovering.get(key)
      if (!alerted && rec !== undefined) {
        recovering.delete(key) // 记录已释放，计时作废
        rec = undefined
      }
      const announceRefreshed = (): void => {
        if (m.refreshed.has(windowId)) return
        m.refreshed.add(windowId)
        alerts.push({ key, kind: 'refreshed', providerId: p.id, providerLabel: p.label, itemLabel: item.label, percent: pct, resetAt: item.resetAt })
      }
      if (alerted) {
        if (pct <= recoverLine) {
          if (!announced) {
            // 额度窗口翻页（之前提醒过的窗口都已结束）且额度回来了：提醒一次，释放旧记录。
            m.low.clear()
            m.exhausted.clear()
            announceRefreshed()
            recovering.delete(key)
            rec = undefined
          } else {
            // 同一窗口（或旧窗口尚未结束）读数回升：开始 / 继续计时。
            const next: UsageRecovery = rec === undefined || !sameWindow(rec.windowId, windowId)
              ? { since: now, windowId, preDrop: prev }
              : rec.preDrop === undefined && prev !== undefined ? { ...rec, preDrop: prev } : rec
            recovering.set(key, next)
            rec = next
          }
        } else if (rec !== undefined && (!sameWindow(rec.windowId, windowId) || rec.preDrop === undefined || pct >= rec.preDrop - SNAP_BACK_TOLERANCE_PERCENT)) {
          // 读数回到恢复线以上，且回到了下跌前的水平附近：上游假低值回弹，计时作废。
          recovering.delete(key)
          rec = undefined
        }
        if (rec !== undefined && now - rec.since >= RECOVER_CONFIRM_MS) {
          // 回升持续够久（中途只有远低于下跌前水平的真实消耗）：确认是充值/重置。
          dropSame(m.low, rec.windowId)
          dropSame(m.exhausted, rec.windowId)
          announceRefreshed()
          recovering.delete(key)
        }
      }

      // ── 见底 / 用完 ─────────────────────────────────────────────────────
      if (pct >= EXHAUSTED_PERCENT) {
        // 用完比见底严重一级：同一窗口里见底提醒过之后，仍再提醒这一次。
        const escalate = !holdsSame(m.exhausted, windowId) && holdsSame(m.low, windowId)
        if (!announced || escalate) {
          alerts.push({ key, kind: 'exhausted', providerId: p.id, providerLabel: p.label, itemLabel: item.label, percent: pct, resetAt: item.resetAt })
          m.low.add(windowId)
          m.exhausted.add(windowId)
          dropSame(m.refreshed, windowId) // 新一轮提醒消耗掉这个窗口的「已刷新」
        }
      } else if (pct > lowLine && !announced) {
        // 本窗口首次见底：提醒一次并记账。
        alerts.push({ key, kind: 'low', providerId: p.id, providerLabel: p.label, itemLabel: item.label, percent: pct, resetAt: item.resetAt })
        m.low.add(windowId)
        dropSame(m.refreshed, windowId)
      }

      if (isEmptyMarks(m)) marks.delete(key)
      lastPercent.set(key, pct)
    }
  }
  // 条目本轮消失：只清理纯记账的 lastPercent 与回升计时。提醒标记必须留着：
  // 网关偶发一轮空（卡闪没），条目回来时窗口并没变，清了就会再弹一次。
  for (const key of [...lastPercent.keys()]) if (!seen.has(key)) lastPercent.delete(key)
  for (const key of [...recovering.keys()]) if (!seen.has(key)) recovering.delete(key)
  return { alerts, state: { marks, recovering, lastPercent } }
}

/**
 * 合并可见 toast 列表：本轮新触发的提醒替换该条目正在显示的那条（升级或刷新），
 * 其余保留到用户点 ✕ 或超过 {@link TOAST_VISIBLE_MS} 自动收起。
 * 每个条目同一时刻最多一条 toast。
 * @param visible - 上一轮可见的 toast（用户点 ✕ 关掉的不在其中，所以不会被加回来）。
 * @param fired - 本轮新触发的提醒。
 * @param now - 当前时间（毫秒）。
 * @returns 新的可见列表。
 */
export function mergeUsageToasts(visible: readonly UsageAlert[], fired: readonly UsageAlert[], now: number): UsageAlert[] {
  const byKey = new Map<string, UsageAlert>()
  for (const a of visible) {
    if (a.at !== undefined && now - a.at > TOAST_VISIBLE_MS) continue // 自动收起
    byKey.set(a.key, a)
  }
  for (const a of fired) byKey.set(a.key, { ...a, at: now })
  return [...byKey.values()]
}

/**
 * 序列化提醒状态供 localStorage 持久化（Map/Set → JSON 数组）。
 * @param state - 待持久化的状态。
 * @returns JSON 字符串。
 */
export function serializeUsageAlertState(state: UsageAlertState): string {
  return JSON.stringify({
    v: 3,
    marks: [...state.marks.entries()].map(([key, m]) => [key, { low: [...m.low], exhausted: [...m.exhausted], refreshed: [...m.refreshed] }]),
    recovering: [...state.recovering.entries()].map(([key, r]) => [key, { since: r.since, windowId: r.windowId, ...(r.preDrop === undefined ? {} : { preDrop: r.preDrop }) }]),
    lastPercent: [...state.lastPercent.entries()],
  })
}

/**
 * 反序列化持久化的提醒状态；格式不符 / 损坏时返回 undefined（回退空白状态）。
 *
 * 兼容 v1 / v2（旧版按「阈值 + eta」记 `shown` / `firedEta`）：`shown` 里记着的窗口
 * 就是已经提醒过的窗口，迁成见底记录；当时读数已 ≥ 100% 的再补一条用完记录。
 * 这样升级后正在见底/用完的条目不会齐刷刷再弹一轮。`firedEta` 不再有对应物，丢弃。
 * @param json - localStorage 里读出的字符串。
 * @returns 状态，或 undefined。
 */
export function deserializeUsageAlertState(json: string): UsageAlertState | undefined {
  try {
    const raw = JSON.parse(json) as {
      v?: unknown
      marks?: unknown
      recovering?: unknown
      lastPercent?: unknown
      shown?: unknown
    }
    if (raw?.v !== 1 && raw?.v !== 2 && raw?.v !== 3) return undefined
    const entries = (value: unknown): Array<[string, unknown]> => (Array.isArray(value) ? value.filter((e): e is [string, unknown] => Array.isArray(e) && typeof e[0] === 'string') : [])
    const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((e): e is string => typeof e === 'string') : [])
    const state = createUsageAlertState()
    for (const [k, v] of entries(raw.lastPercent)) if (typeof v === 'number') state.lastPercent.set(k, v)
    if (raw.v === 3) {
      for (const [k, v] of entries(raw.marks)) {
        if (v === null || typeof v !== 'object') continue
        const o = v as { low?: unknown; exhausted?: unknown; refreshed?: unknown }
        state.marks.set(k, { low: new Set(strings(o.low)), exhausted: new Set(strings(o.exhausted)), refreshed: new Set(strings(o.refreshed)) })
      }
      for (const [k, v] of entries(raw.recovering)) {
        if (v === null || typeof v !== 'object') continue
        const o = v as { since?: unknown; windowId?: unknown; preDrop?: unknown }
        if (typeof o.since !== 'number' || typeof o.windowId !== 'string') continue
        state.recovering.set(k, { since: o.since, windowId: o.windowId, preDrop: typeof o.preDrop === 'number' ? o.preDrop : undefined })
      }
      return state
    }
    // v1 / v2 → v3
    for (const [k, w] of entries(raw.shown)) {
      if (typeof w !== 'string') continue
      const m = state.marks.get(k) ?? { low: new Set<string>(), exhausted: new Set<string>(), refreshed: new Set<string>() }
      m.low.add(w)
      if ((state.lastPercent.get(k) ?? 0) >= EXHAUSTED_PERCENT) m.exhausted.add(w)
      state.marks.set(k, m)
    }
    return state
  } catch {
    return undefined
  }
}

/**
 * 把分钟数格式化为与面板 eta.minutes / eta.hours / eta.days 同粒度的时长片段
 * （如「约 45 分钟」/「~2.3 h」），供余额行的 {eta} 插槽复用。
 * @param minutes - 预计耗尽的分钟数。
 * @param t - 当前语言的翻译函数。
 */
export function formatEtaSpan(minutes: number, t: TFn): string {
  if (minutes < 60) return t('eta.span.minutes', { n: minutes })
  if (minutes < 60 * 24) return t('eta.span.hours', { n: (minutes / 60).toFixed(1) })
  return t('eta.span.days', { n: (minutes / 1440).toFixed(1) })
}
