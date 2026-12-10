/**
 * The quota pill + panel, mounted into the frame-wide `shell.overlay` slot:
 * a bottom-right "会员额度" pill that toggles a panel listing every platform's
 * plan quota (direct API-key platforms first, MCP fallback platforms after).
 * The card of the platform the visible session's model runs on is pinned to
 * the top of that list (see panel-order.ts); the rest keep the host order.
 *
 * API keys sync from DSH automatically — the panel only surfaces which
 * credential ref supplied each platform; manual entry stays available behind
 * a collapsed section for platforms DSH does not know about.
 */

import type { InjectFace, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: the `shell.overlay` slot declaration.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { summarizeItems, type PanelItem, type PanelProvider, type QuotaPanelFace, type QuotaPanelState } from './controller.ts'
import { moveItem, orderProviders, providerRowOf } from './panel-order.ts'
import { alertCount, alertLines, providerAlertCount, providerAlertLines } from './alerts.ts'
import { willResetBeforeEta, type UsageAlert } from './usage-alerts.ts'
import { selectHeadlineWindow } from '../window-rank.ts'
import { buildDiagnosticReport, classifyQuotaIssue, isLoginStateFailure, redactSecrets } from '../diagnostics.ts'
import { resolveEntryVisibility } from './dock-logic.ts'
import { visibleSessionCwdOf, visibleSessionIdOf, sessionTokenUsageOf } from './session-model.ts'
import { deriveSessionSpendView, sessionCardNote, sessionCardVisible, sessionUsageRows } from './session-card.ts'
import { formatTokens } from './pricing.ts'
import { billingLine } from './billing-line.ts'
import { cardSpeedsOf, speedTone, type CardSpeedView } from './speed-line.ts'
import { sparklinePoints } from './sparkline.ts'
import { translate, type LocaleKey, type TFn } from './locale.ts'

/** Props the renderer binds for the quota panel. */
export type QuotaPanelProps = PropsRuntime<'shell.overlay'> & InjectFace<QuotaPanelFace>

/** localStorage key for the user-dragged pill position. */
const POS_KEY = 'dsh-quota:pill-pos'
/** Pointer travel below this many px still counts as a click, not a drag. */
const DRAG_THRESHOLD_PX = 5
/** Viewport margin kept around the pill while dragging/clamping. */
const POS_MARGIN = 4

/**
 * Pill top-left plus its measured size. The size lets both anchor modes
 * (left/top when the panel drops below, right/bottom when it rises above)
 * keep the pill pinned at the exact same spot while dragging.
 */
interface PillPos { x: number; y: number; w: number; h: number }

/**
 * Keep the pill fully inside the viewport. Positions are rounded to whole
 * pixels: drag coordinates and `getBoundingClientRect()` are fractional, and
 * a floating widget parked on a half pixel gets composited with subpixel
 * offsets, which makes the small ring look blurry. Rounding is the only
 * change here — the widget's size and shape stay exactly as designed.
 */
function clampPillPos(p: PillPos): PillPos {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const w = Math.round(p.w)
  const h = Math.round(p.h)
  return {
    w,
    h,
    x: Math.round(Math.min(Math.max(p.x, POS_MARGIN), Math.max(POS_MARGIN, vw - w - POS_MARGIN))),
    y: Math.round(Math.min(Math.max(p.y, POS_MARGIN), Math.max(POS_MARGIN, vh - h - POS_MARGIN))),
  }
}

/** Read the stored pill position; a missing/corrupt entry falls back to the default corner. */
function loadPillPos(): PillPos | null {
  try {
    const raw = window.localStorage.getItem(POS_KEY)
    if (!raw) return null
    const p = JSON.parse(raw) as Partial<PillPos>
    if (typeof p.x === 'number' && typeof p.y === 'number') {
      return clampPillPos({ x: p.x, y: p.y, w: p.w ?? 160, h: p.h ?? 36 })
    }
  } catch { /* corrupted entry — fall back to the default corner */ }
  return null
}

/** Pill dot color from the provider status set. */
function dotClass(state: QuotaPanelState): string {
  if (state.providers.length === 0) return 'dq-dot--idle'
  if (state.providers.some((p) => p.status === 'ok')) {
    return state.providers.some((p) => p.status !== 'ok') ? 'dq-dot--warn' : 'dq-dot--ok'
  }
  return 'dq-dot--err'
}

function badgeClass(status: string): string {
  switch (status) {
    case 'ok': return 'dq-badge--ok'
    case 'missing-key': return 'dq-badge--missing-key'
    case 'missing-mcp': return 'dq-badge--missing-mcp'
    default: return 'dq-badge--error'
  }
}

/** Human label for a credential source layer. */
function sourceText(source: string | undefined, t: TFn): string {
  switch (source) {
    case 'env': return t('source.env')
    case 'project-env': return t('source.project-env')
    case 'user-env': return t('source.user-env')
    default: return t('source.dsh')
  }
}

/** Bar fill color class from a 0-100 percent. */
function fillClass(percent: number): string {
  if (percent >= 85) return 'dq-item-fill--danger'
  if (percent >= 60) return 'dq-item-fill--warn'
  return 'dq-item-fill--ok'
}

/** Compact reset label, e.g. "8/21 08:23 重置" / "resets 8/21 08:23". */
function resetText(iso: string | undefined, t: TFn): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const sameDay = d.toDateString() === new Date().toDateString()
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const time = `${hh}:${mm}`
  return sameDay
    ? t('reset.today', { time })
    : t('reset.day', { date: `${d.getMonth() + 1}/${d.getDate()}`, time })
}

/** One usage toast's copy: running low / used up (with its reset time when known) / refreshed. */
function usageAlertText(a: UsageAlert, t: TFn): string {
  const base = { label: a.providerLabel, item: a.itemLabel }
  if (a.kind === 'refreshed') {
    return t('usageAlert.refreshed', { ...base, remaining: Math.max(0, Math.min(100, Math.round(100 - (a.percent ?? 0)))) })
  }
  if (a.kind === 'exhausted') {
    const reset = resetText(a.resetAt, t)
    return reset ? t('usageAlert.exhausted.reset', { ...base, reset }) : t('usageAlert.exhausted', base)
  }
  return t('usageAlert.low', { ...base, percent: Math.round(a.percent ?? 0) })
}

/** 主数字格式：>=100 取整，其余一位小数（499.6 → 500，86.24 → 86.2）。 */
function formatSpeed(tps: number): string {
  return tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1)
}

/** 速度档位 → 数字颜色类（未定型时不加类，保持主文字色）。 */
function toneClass(tone: ReturnType<typeof speedTone>): string {
  return tone === undefined ? '' : `dq-speed-num--${tone}`
}

/**
 * 卡片里的测速行。
 *
 * 排版原则：主数字（总吞吐）最大最亮，其余读数一律小字次级色——用户扫一眼
 * 只需要知道「这个平台现在多快」，细节在 title 里。
 */
function SpeedRow({ speed, t }: { speed: CardSpeedView; t: TFn }) {
  if (speed.kind === 'batched') {
    return (
      <div className="dq-speed dq-speed--batched" title={t('speed.batchedTitle')}>
        <span className="dq-speed-label">{t('speed.label')}</span>
        <span className="dq-speed-batched">{t('speed.batched')}</span>
        <span className="dq-speed-meta">{t('speed.skipped', { n: speed.skipped })}</span>
      </div>
    )
  }
  const meta: string[] = []
  if (speed.typical !== undefined) meta.push(t('speed.typical', { n: formatSpeed(speed.typical) }))
  if (speed.ttftMs !== undefined) meta.push(t('speed.ttft', { ms: speed.ttftMs }))
  if (speed.bodyTps !== undefined) meta.push(t('speed.body', { n: formatSpeed(speed.bodyTps) }))
  meta.push(t('speed.samples', { n: speed.n }))
  if (speed.skipped > 0) meta.push(t('speed.skipped', { n: speed.skipped }))
  return (
    <div className="dq-speed" title={`${t('speed.title')}\n${speed.model}`}>
      <span className="dq-speed-label">{t('speed.label')}</span>
      {speed.headline === undefined
        ? <span className="dq-speed-meta">{t('speed.noUsage')}</span>
        : (
          <span className="dq-speed-main">
            <span className={`dq-speed-value ${toneClass(speedTone(speed.headline))}`}>{formatSpeed(speed.headline)}</span>
            <span className="dq-speed-unit">{t('speed.unit')}</span>
          </span>
        )}
      <span className="dq-speed-meta">{meta.join(' · ')}</span>
    </div>
  )
}

/** Compact ETA label, e.g. "约 45 分钟后耗尽" / "depletes in ~2.3 h". */
function etaText(minutes: number, t: TFn): string {
  if (minutes < 60) return t('eta.minutes', { n: minutes })
  if (minutes < 60 * 24) return t('eta.hours', { n: (minutes / 60).toFixed(1) })
  return t('eta.days', { n: (minutes / 1440).toFixed(1) })
}

/** localStorage key for the floater shape: 药丸 pill / 悬浮环 ring. */
const MODE_KEY = 'dsh-quota:pill-mode'
type FloaterMode = 'pill' | 'ring'

function loadMode(): FloaterMode {
  try {
    return window.localStorage.getItem(MODE_KEY) === 'ring' ? 'ring' : 'pill'
  } catch { return 'pill' }
}

/** localStorage key for the session card's expanded state (default collapsed). */
const SESSION_OPEN_KEY = 'dsh-quota:session-open'

function loadSessionOpen(): boolean {
  try { return window.localStorage.getItem(SESSION_OPEN_KEY) === '1' } catch { return false }
}

/** The headline percent item of a provider card (tightest window first). */
export function headlineItem(p: PanelProvider): PanelItem | undefined {
  return selectHeadlineWindow(p.items)
}

/** Ring geometry (SVG viewBox 46×46). */
const RING_R = 19.5
const RING_C = 2 * Math.PI * RING_R
/** Carousel dwell per provider while the ring cycles. */
const RING_CAROUSEL_MS = 4000

/** The pill + panel entry. */
export function QuotaPanel(props: QuotaPanelProps) {
  const state = props.useQuotaPanel((snapshot) => snapshot)
  const t: TFn = (key, params) => translate(state.lang, key, params)
  const busy = state.busy
  const okCount = state.providers.filter((p) => p.status === 'ok').length
  const totalCount = state.providers.length

  // Follow the visible session's model. `useSessions` exposes the session
  // LIST, and the visible session is the row the main view retains
  // (`retainedBy.mainView`) — client runtimes ≤ 0.1.6 also carried a flat
  // `current` id, which 0.1.7 dropped. Reading only `current` (as before) left
  // this null forever on 0.1.7, so the pill froze on the deployment default
  // model — and since a session's model switch also saves that default, it
  // never came back. Falls back to the host default-model summary.
  const currentSessionId = props.useSessions?.(visibleSessionIdOf)
  const currentSessionCwd = props.useSessions?.(visibleSessionCwdOf)
  // 本会话 token 用量投影（root 作用域可读）：selector 直接返回
  // values.tokenUsage 对象引用，发布不变时不会触发重渲染。
  const tokenUsage = props.useSessions?.(sessionTokenUsageOf)
  useEffect(() => {
    props.watchSession(currentSessionId ?? undefined)
  }, [currentSessionId])
  // 先按模型 id 的 provider 前缀认领（magpie 的多行共用一个凭证引用），再按
  // apiKeyEnv 精确对应（同平台多号也准），最后退回名称模糊匹配。
  const activeProvider = state.sessionModel?.provider ?? state.currentModel.provider
  const activeModel = state.sessionModel?.model ?? state.currentModel.model
  const rowFor = (provider: string, model?: string): PanelProvider | undefined =>
    providerRowOf(state.providers, provider, state.providerKeyRefs, model)
  const activeRowId = rowFor(activeProvider, activeModel)?.id ?? ''
  // 卡片顺序：自定义拖拽顺序 > DSH 模型选择框默认顺序（不再把当前在用卡片自动置顶）。
  const orderedProviders = orderProviders(
    state.providers,
    state.providerOrder,
    state.catalogGroups,
    state.providerKeyRefs,
  )
  const sessionSummary = state.sessionModel ? summarizeItems(rowFor(state.sessionModel.provider, state.sessionModel.model), state.lang) : ''
  // 默认模型的摘要同样在本地按当前语言拼（host 下发的 summary 文案固定中文）。
  const defaultSummary = summarizeItems(rowFor(state.currentModel.provider, state.currentModel.model), state.lang)
  const summary = sessionSummary || defaultSummary || state.currentModel.summary
  const modelFrom = state.sessionModel
    ? `${t('model.from.session')} ${state.sessionModel.provider}/${state.sessionModel.model}`
    : `${t('model.from.default')} ${state.currentModel.provider}/${state.currentModel.model}`
  // Pill 主文案：当前模型名（会话优先，默认模型兜底，都没有才显示"会员额度"）。
  const modelName = state.sessionModel?.model || state.currentModel.model || ''

  // ── 本会话 token 用量与今日三层账本数据 ─────────────────────────
  const billingProvider = rowFor((state.sessionModel ?? state.currentModel).provider, (state.sessionModel ?? state.currentModel).model)
  const isSubscriptionPlan = Boolean(
    billingProvider
    && billingProvider.status === 'ok'
    && billingProvider.items.some((i) => i.percent !== undefined)
    && !billingProvider.items.some((i) => /余额|balance/i.test(i.label)),
  )
  const spendView = deriveSessionSpendView({
    sessionId: currentSessionId ?? undefined,
    sessionCwd: currentSessionCwd ?? undefined,
    activeProvider,
    activeModel,
    tokenUsage,
    ledger: state.ledger,
    isSubscriptionPlan,
    t,
  })
  const usageRows = sessionUsageRows(spendView.effectiveUsage, { includeCacheWrite: true })
  const showUsageCard = sessionCardVisible(
    currentSessionId !== undefined || state.sessionModel !== null,
    spendView.effectiveUsage,
  )
  const sessionNote = sessionCardNote(spendView.effectiveUsage)
  const sessionModelLabel = state.sessionModel ? `${state.sessionModel.provider}/${state.sessionModel.model}` : ''
  const costText = spendView.fullCostText
  const shortCostText = spendView.shortCostText
  // 计费周期行：会话模型所在平台按自身计费形态（周/月/短窗口/余额）
  // 给「本周消耗 / 预计耗尽」一句话（billing-line.ts 纯函数）。
  const billingText = showUsageCard ? billingLine(billingProvider, t) : ''

  // 红点 = 用量越阈值条目 + 查询失败平台 + 登录失效提醒；面板头部、悬浮球
  // tooltip 与对应平台卡片共用 alerts.ts 的同一份判定。
  const alerts = alertCount(state)
  const alertTexts = alertLines(state, t)
  const tooltip = summary ? t('pill.title.summary', { from: modelFrom, summary }) : t('pill.title.default')

  // ── 悬浮球形态（药丸/悬浮环）+ 红点告警 ─────────────────────────
  const [mode, setMode] = useState<FloaterMode>(() => (typeof window === 'undefined' ? 'pill' : loadMode()))
  const toggleMode = (): void => {
    const next: FloaterMode = mode === 'pill' ? 'ring' : 'pill'
    setMode(next)
    try { window.localStorage.setItem(MODE_KEY, next) } catch { /* private mode */ }
  }

  // ── 本会话卡片：收/展状态（默认收起，localStorage 记住手动展开）────────
  const [sessionOpen, setSessionOpen] = useState(() => (typeof window === 'undefined' ? false : loadSessionOpen()))
  const toggleSession = (): void => {
    const next = !sessionOpen
    setSessionOpen(next)
    try { window.localStorage.setItem(SESSION_OPEN_KEY, next ? '1' : '0') } catch { /* private mode */ }
  }

  // 悬浮环焦点平台：优先跟随当前会话模型对应的卡片；无对应时在 ok 且
  // 有百分比条目的平台间轮播（悬停暂停）。
  const ringCandidates = state.providers.filter((p) => p.status === 'ok' && headlineItem(p) !== undefined)
  const sessionPlatformId = state.sessionModel ? (rowFor(state.sessionModel.provider, state.sessionModel.model)?.id ?? '') : ''
  const sessionIdx = ringCandidates.findIndex((p) => p.id === sessionPlatformId || p.id.startsWith(`${sessionPlatformId}#`))
  const [carouselIdx, setCarouselIdx] = useState(0)
  const [ringHover, setRingHover] = useState(false)
  useEffect(() => {
    if (mode !== 'ring' || ringHover || ringCandidates.length < 2) return
    const t = setInterval(() => { setCarouselIdx((i) => i + 1) }, RING_CAROUSEL_MS)
    return () => clearInterval(t)
  }, [mode, ringHover, ringCandidates.length])
  const ringFocus = ringCandidates[sessionIdx >= 0 ? sessionIdx : carouselIdx % Math.max(1, ringCandidates.length)]
  const ringItem = ringFocus ? headlineItem(ringFocus) : undefined
  const ringPercent = ringItem?.percent // 已用占比
  const ringRemaining = ringPercent !== undefined ? Math.max(0, Math.min(100, 100 - ringPercent)) : undefined

  // ── 可拖拽悬浮球 ────────────────────────────────────────────────
  // pos 为 null 时走 CSS 默认右下角；一旦拖动过就记录小球左上角坐标
  // （localStorage 持久化），之后用内联样式定位。小球在上半屏时面板
  // 向下展开（pill 渲染在最前、left/top 锚定），下半屏时向上展开
  // （pill 渲染在最后、right/bottom 锚定），两种锚定都保证小球不动。
  const [pos, setPos] = useState<PillPos | null>(() => (typeof window === 'undefined' ? null : loadPillPos()))
  const [dragging, setDragging] = useState(false)
  const pillRef = useRef<HTMLButtonElement | null>(null)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    base: PillPos
    latest: PillPos
    moved: boolean
  } | null>(null)
  /** Drag end still fires a click on the pill — swallow exactly one. */
  const suppressClickRef = useRef(false)

  // Re-measure the pill after mount and on viewport resize, so a stale
  // stored size (model-name length changed) never pushes it off-screen.
  useEffect(() => {
    const measure = (): void => {
      const rect = pillRef.current?.getBoundingClientRect()
      if (!rect) return
      setPos((p) => (p ? clampPillPos({ x: rect.left, y: rect.top, w: rect.width, h: rect.height }) : p))
    }
    measure()
    window.addEventListener('resize', measure)
    return () => { window.removeEventListener('resize', measure) }
  }, [])

  const onPillPointerDown = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    if (e.button !== 0) return
    const rect = e.currentTarget.getBoundingClientRect()
    const base: PillPos = { x: rect.left, y: rect.top, w: rect.width, h: rect.height }
    dragRef.current = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, base, latest: base, moved: false }
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const onPillPointerMove = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const d = dragRef.current
    if (!d || e.pointerId !== d.pointerId) return
    const dx = e.clientX - d.startX
    const dy = e.clientY - d.startY
    if (!d.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
    d.moved = true
    setDragging(true)
    const next = clampPillPos({ ...d.base, x: d.base.x + dx, y: d.base.y + dy })
    d.latest = next
    setPos(next)
  }

  const onPillPointerUp = (e: ReactPointerEvent<HTMLButtonElement>): void => {
    const d = dragRef.current
    if (!d || e.pointerId !== d.pointerId) return
    dragRef.current = null
    setDragging(false)
    if (d.moved) {
      suppressClickRef.current = true
      try { window.localStorage.setItem(POS_KEY, JSON.stringify(d.latest)) } catch { /* private mode */ }
    }
  }

  // 上半屏 → 面板向下展开（pill 最前 + left/top 锚定）；下半屏（含默认
  // 位置）→ 面板向上展开（pill 最后 + right/bottom 锚定）。
  const flip = pos !== null && pos.y < window.innerHeight / 2
  const rootStyle: CSSProperties | undefined = pos === null
    ? undefined
    : flip
      // flip 模式下必须左对齐：根元素宽度由更宽的面板撑开，右对齐会把
      // 小球推离拖拽落点。
      ? { left: pos.x, top: pos.y, right: 'auto', bottom: 'auto', alignItems: 'flex-start' }
      : { right: window.innerWidth - pos.x - pos.w, bottom: window.innerHeight - pos.y - pos.h }

  // 贴边微缩：拖到屏幕左右边缘时收成半隐小条（面板展开时不缩）。
  const edge = pos !== null && !state.open
    ? pos.x <= 12 ? 'l' : pos.x + pos.w >= window.innerWidth - 12 ? 'r' : ''
    : ''

  // 点击面板外部自动收起：面板打开时在 document 捕获阶段监听 pointerdown，
  // 目标落在根元素（悬浮球 + 面板 + toast）之外就关闭。悬浮球在根元素内，
  // 其 click 切换逻辑不受影响。
  const rootRef = useRef<HTMLDivElement | null>(null)
  /** 面板滚动容器：换会话时把滚动位置归零（见下面的 effect）。 */
  const panelRef = useRef<HTMLDivElement | null>(null)
  // 换会话 / 重新打开面板时把列表滚回顶部。头部是 sticky 的，滚动位置残留会
  // 把第一张卡（本会话用量）压在头部下面——看起来就像那张卡不见了。
  useEffect(() => {
    const el = panelRef.current
    if (el) el.scrollTop = 0
  }, [currentSessionId, state.open])
  useEffect(() => {
    if (!state.open) return
    const onDown = (e: PointerEvent): void => {
      const root = rootRef.current
      if (e.target instanceof Element && e.target.closest('[data-dsh-quota-trigger]')) return
      if (root && e.target instanceof Node && !root.contains(e.target)) props.close()
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => { document.removeEventListener('pointerdown', onDown, true) }
  }, [state.open])

  // ── 卡片拖拽自定义排序（⋮⋮ 手柄捕获 + 实时让位预览 + 边缘自动滚屏）────
  const [dragOrder, setDragOrder] = useState<string[] | null>(null)
  const [draggingCardId, setDraggingCardId] = useState<string | null>(null)
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const cardDragRef = useRef<{
    pointerId: number
    cardId: string
    initialIds: string[]
    currentIds: string[]
    lastClientY: number
    scrollRaf: number | null
  } | null>(null)

  const providerById = new Map(state.providers.map((p) => [p.id, p]))
  const displayedProviders = dragOrder
    ? dragOrder.map((id) => providerById.get(id)).filter((p): p is PanelProvider => p !== undefined)
    : orderedProviders

  const stopCardAutoScroll = (): void => {
    const d = cardDragRef.current
    if (d && d.scrollRaf !== null) {
      window.cancelAnimationFrame(d.scrollRaf)
      d.scrollRaf = null
    }
  }

  const reorderAtPointerY = (clientY: number): void => {
    const d = cardDragRef.current
    if (!d) return
    const ids = d.currentIds
    const from = ids.indexOf(d.cardId)
    if (from < 0) return
    let target = from
    for (let i = from + 1; i < ids.length; i += 1) {
      const el = cardRefs.current.get(ids[i]!)
      if (!el) continue
      const rect = el.getBoundingClientRect()
      if (clientY > rect.top + rect.height / 2) target = i
      else break
    }
    if (target === from) {
      for (let i = from - 1; i >= 0; i -= 1) {
        const el = cardRefs.current.get(ids[i]!)
        if (!el) continue
        const rect = el.getBoundingClientRect()
        if (clientY < rect.top + rect.height / 2) target = i
        else break
      }
    }
    if (target !== from) {
      const next = moveItem(ids, from, target)
      d.currentIds = next
      setDragOrder(next)
    }
  }

  const syncEdgeAutoScroll = (): void => {
    const d = cardDragRef.current
    const scroller = panelRef.current
    if (!d || !scroller) return
    const EDGE_PX = 42
    const MAX_STEP = 10
    const computeStep = (): number => {
      const cur = cardDragRef.current
      const el = panelRef.current
      if (!cur || !el) return 0
      const r = el.getBoundingClientRect()
      if (cur.lastClientY < r.top + EDGE_PX && el.scrollTop > 0) {
        const ratio = Math.min(1, (r.top + EDGE_PX - cur.lastClientY) / EDGE_PX)
        return -Math.max(2, Math.round(MAX_STEP * ratio))
      }
      if (cur.lastClientY > r.bottom - EDGE_PX && el.scrollTop + el.clientHeight < el.scrollHeight) {
        const ratio = Math.min(1, (cur.lastClientY - (r.bottom - EDGE_PX)) / EDGE_PX)
        return Math.max(2, Math.round(MAX_STEP * ratio))
      }
      return 0
    }
    if (computeStep() === 0) {
      stopCardAutoScroll()
      return
    }
    if (d.scrollRaf !== null) return
    const tick = (): void => {
      const cur = cardDragRef.current
      const el = panelRef.current
      if (!cur || !el) return
      cur.scrollRaf = null
      const step = computeStep()
      if (step !== 0) {
        el.scrollTop += step
        reorderAtPointerY(cur.lastClientY)
        cur.scrollRaf = window.requestAnimationFrame(tick)
      }
    }
    d.scrollRaf = window.requestAnimationFrame(tick)
  }

  const cancelCardDrag = (): void => {
    stopCardAutoScroll()
    cardDragRef.current = null
    setDraggingCardId(null)
    setDragOrder(null)
  }

  const finishCardDrag = (): void => {
    const d = cardDragRef.current
    stopCardAutoScroll()
    cardDragRef.current = null
    setDraggingCardId(null)
    setDragOrder(null)
    if (!d) return
    const changed = d.currentIds.length === d.initialIds.length
      && d.currentIds.some((id, idx) => id !== d.initialIds[idx])
    if (changed) props.setProviderOrder(d.currentIds)
  }

  const onCardDragDown = (e: ReactPointerEvent<HTMLSpanElement>, cardId: string): void => {
    if (e.button !== 0 || orderedProviders.length < 2) return
    e.preventDefault()
    e.stopPropagation()
    const initialIds = orderedProviders.map((x) => x.id)
    cardDragRef.current = {
      pointerId: e.pointerId,
      cardId,
      initialIds,
      currentIds: initialIds,
      lastClientY: e.clientY,
      scrollRaf: null,
    }
    setDraggingCardId(cardId)
    setDragOrder(initialIds)
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  const onCardDragMove = (e: ReactPointerEvent<HTMLSpanElement>): void => {
    const d = cardDragRef.current
    if (!d || e.pointerId !== d.pointerId) return
    d.lastClientY = e.clientY
    reorderAtPointerY(e.clientY)
    syncEdgeAutoScroll()
  }

  const onCardDragUp = (e: ReactPointerEvent<HTMLSpanElement>): void => {
    const d = cardDragRef.current
    if (!d || e.pointerId !== d.pointerId) return
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    finishCardDrag()
  }

  const onCardDragCancel = (e: ReactPointerEvent<HTMLSpanElement>): void => {
    const d = cardDragRef.current
    if (!d || e.pointerId !== d.pointerId) return
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
    cancelCardDrag()
  }

  useEffect(() => {
    if (!state.open && cardDragRef.current) cancelCardDrag()
  }, [state.open])

  useEffect(() => {
    if (!draggingCardId) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      cancelCardDrag()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => { window.removeEventListener('keydown', onKeyDown, true) }
  }, [draggingCardId])

  useEffect(() => () => { stopCardAutoScroll() }, [])

  // 红点告警 Badge（两种形态共用）：只做计数提示、不拦截点击，确保用户点悬浮球
  // 任何位置都能先展开面板看清告警内容；标为已读放在面板头部「⚠ N 项告警」按钮上。
  const badge = alerts > 0 && <span className="dq-alert">{alerts > 99 ? '99+' : alerts}</span>

  const dragHandlers = {
    onPointerDown: onPillPointerDown,
    onPointerMove: onPillPointerMove,
    onPointerUp: onPillPointerUp,
    onPointerCancel: onPillPointerUp,
    onClick: () => {
      if (suppressClickRef.current) {
        suppressClickRef.current = false
        return
      }
      props.toggle()
    },
  }

  const pill = (
    <button
      ref={pillRef}
      type="button"
      className={`dq-pill${dragging ? ' dq-pill--dragging' : ''}${edge ? ` dq-floater--edge-${edge}` : ''}`}
      // DOM 顺序固定为最后（面板向上展开）；flip 时用 flex order 把小球
      // 视觉移到最前（面板向下展开），避免跨中线拖拽时 DOM 重挂导致
      // pointer capture 丢失。
      style={flip ? { order: -1 } : undefined}
      {...dragHandlers}
      title={alertTexts.length > 0 ? `${tooltip}\n${t('alert.list', { alerts: alertTexts.join(' · ') })}` : tooltip}
    >
      <span className={`dq-dot ${dotClass(state)}`} />
      <span className="dq-pill-name">{modelName || t('pill.defaultName')}</span>
      {summary && <span className="dq-pill-model">{summary}</span>}
      {badge}
    </button>
  )

  const ring = (
    <button
      ref={pillRef}
      type="button"
      className={`dq-ring${dragging ? ' dq-pill--dragging' : ''}${edge ? ` dq-floater--edge-${edge}` : ''}`}
      style={flip ? { order: -1 } : undefined}
      {...dragHandlers}
      onPointerEnter={() => { setRingHover(true) }}
      onPointerLeave={() => { setRingHover(false) }}
      title={ringFocus && ringItem
        ? t('ring.title.focus', { label: ringFocus.label, item: ringItem.label, percent: Math.round(ringRemaining ?? 0) })
        : t('pill.title.default')}
    >
      <svg viewBox="0 0 46 46" className="dq-ring-svg" aria-hidden="true">
        <circle className="dq-ring-track" cx="23" cy="23" r={RING_R} />
        {ringRemaining !== undefined && (
          <circle
            className={`dq-ring-arc ${ringPercent !== undefined && ringPercent >= 85 ? 'dq-ring-arc--danger' : ringPercent !== undefined && ringPercent >= 60 ? 'dq-ring-arc--warn' : 'dq-ring-arc--ok'}`}
            cx="23" cy="23" r={RING_R}
            transform="rotate(-90 23 23)"
            strokeDasharray={RING_C}
            strokeDashoffset={RING_C * (1 - ringRemaining / 100)}
          />
        )}
      </svg>
      <span className="dq-ring-text">{ringRemaining !== undefined ? `${String(Math.round(ringRemaining))}%` : '—'}</span>
      {badge}
    </button>
  )

  const floater = mode === 'ring' ? ring : pill

  return (
    <div ref={rootRef} className="dq-root" style={rootStyle}>
      {state.loginAlerts.map((a) => (
        <div key={a.id} className="dq-toast" role="alert">
          <span className="dq-toast-text">{t('toast.loginExpired', { label: a.label })}</span>
          {state.loginPending === a.id
            ? <button type="button" className="dq-btn dq-btn--primary" disabled={busy} onClick={() => { props.loginRetry(a.id) }}>{t('toast.retry')}</button>
            : <button type="button" className="dq-btn dq-btn--primary" onClick={() => { props.loginStart(a.id) }}>{t('toast.login')}</button>}
          <button type="button" className="dq-btn dq-btn--ghost" title={t('toast.dismiss')} onClick={() => { props.dismissLogin(a.id) }}>✕</button>
        </div>
      ))}
      {state.usageAlerts.map((a) => (
        <div key={a.key} className={`dq-toast ${a.kind === 'refreshed' ? 'dq-toast--ok' : 'dq-toast--warn'}`} role={a.kind === 'refreshed' ? 'status' : 'alert'}>
          <span aria-hidden="true">{a.kind === 'refreshed' ? '↻' : '⚠'}</span>
          <span className="dq-toast-text">{usageAlertText(a, t)}</span>
          <button type="button" className="dq-btn dq-btn--primary" onClick={() => { props.toggle() }}>{t('usageAlert.view')}</button>
          <button type="button" className="dq-btn dq-btn--ghost" title={t('toast.dismiss')} onClick={() => { props.dismissUsageAlert(a.key) }}>✕</button>
        </div>
      ))}
      {state.open && (
        <div className="dq-panel" ref={panelRef}>
          <div className="dq-panel-head">
            <div className="dq-panel-headline">
              <span className="dq-panel-title">{t('panel.title')}</span>
              {alerts > 0 && (
                <button
                  type="button"
                  className="dq-panel-alert"
                  title={`${alertTexts.join('\n')}\n${t('alert.ack')}`}
                  onClick={() => { props.ackAlerts() }}
                >{t('panel.alerts', { n: alerts })}</button>
              )}
            </div>
            <div className="dq-panel-actions">
              <button
                type="button"
                className="dq-btn dq-btn--ghost"
                title={t('display.switchTitle', { mode: t(`display.${state.displayMode}`) })}
                onClick={() => { props.cycleDisplayMode() }}
              >
                {t(`display.${state.displayMode}`)}
              </button>
              <button type="button" className="dq-btn dq-btn--ghost" title={mode === 'pill' ? t('mode.toRing') : t('mode.toPill')} onClick={toggleMode}>
                {mode === 'pill' ? '◯' : '▬'}
              </button>
              <button type="button" className="dq-btn dq-btn--primary" disabled={busy} onClick={() => { props.refresh() }}>
                {busy ? t('panel.refreshing') : t('panel.refresh')}
              </button>
              <button type="button" className="dq-btn dq-btn--ghost dq-panel-close" title={t('panel.close')} onClick={() => { props.close() }}>✕</button>
            </div>
          </div>
          <div className="dq-panel-body">
            {state.loaded && state.providers.length === 0 && (() => {
              const visibleCandidates = state.candidates.filter((c) => !state.ignoredCandidates.includes(c.id))
              return (
                <div className="dq-onboard">
                  <div className="dq-empty" style={{ padding: 0 }}>{t('panel.empty')}</div>
                  {visibleCandidates.length > 0
                    ? (
                      <>
                        <span className="dq-keys-note">{t('onboard.candidatesTitle')}</span>
                        {visibleCandidates.map((c) => (
                          <div key={c.id} className="dq-onboard-cand">
                            <span style={{ fontWeight: 600 }}>{c.label}</span>
                            <span className="dq-custom-ref">{c.keyRef}</span>
                            <button type="button" className="dq-btn dq-btn--primary" onClick={() => { props.prefillCandidate(c) }}>
                              {t('onboard.prefill')}
                            </button>
                            <button type="button" className="dq-btn dq-btn--ghost" onClick={() => { props.ignoreCandidate(c.id) }}>
                              {t('onboard.ignore')}
                            </button>
                          </div>
                        ))}
                      </>
                    )
                    : (
                      <div className="dq-onboard-actions">
                        {!state.showKeys && (
                          <button type="button" className="dq-btn dq-btn--primary" onClick={() => { props.toggleKeys() }}>
                            {t('onboard.quickKeys')}
                          </button>
                        )}
                        {!state.showCustom && (
                          <button type="button" className="dq-btn dq-btn--ghost" onClick={() => { props.toggleCustom() }}>
                            {t('onboard.quickCustom')}
                          </button>
                        )}
                      </div>
                    )}
                </div>
              )
            })()}
            {showUsageCard && (
              <div className="dq-provider dq-provider--session">
                <button
                  type="button"
                  className="dq-provider-head dq-session-toggle"
                  aria-expanded={sessionOpen}
                  title={t('session.card.toggle')}
                  onClick={toggleSession}
                >
                  <span className="dq-keys-caret">{sessionOpen ? '▾' : '▸'}</span>
                  <span className="dq-provider-name">{t('session.card.title')}</span>
                  {sessionModelLabel && <span className="dq-badge dq-badge--api">{sessionModelLabel}</span>}
                  {!sessionOpen && (shortCostText
                    ? <span className="dq-session-peek" title={costText}>{shortCostText}</span>
                    : sessionNote !== '' && (
                      <span
                        className="dq-session-peek"
                        title={t(sessionNote === 'pending' ? 'session.card.pending' : 'session.card.empty')}
                      >
                        {t(sessionNote === 'pending' ? 'session.card.pending.short' : 'session.card.empty.short')}
                      </span>
                    ))}
                </button>
                {sessionOpen && (
                  <>
                    {usageRows.length > 0
                      ? (
                        <div className="dq-items">
                          {usageRows.map((row) => (
                            <div key={row.key} className="dq-item">
                              <span className="dq-item-label">{t(row.key)}</span>
                              <span className="dq-item-bar" style={{ background: 'transparent' }} />
                              <span className="dq-item-value">{formatTokens(row.value)}</span>
                            </div>
                          ))}
                        </div>
                      )
                      : (
                        <span className="dq-provider-key dq-session-empty">
                          {t(sessionNote === 'pending' ? 'session.card.pending' : 'session.card.empty')}
                        </span>
                      )}
                    {costText && (
                      <span className="dq-provider-key dq-session-billing" title={costText}>
                        {costText}
                      </span>
                    )}
                    {spendView.extraActivityLine && (
                      <span className="dq-provider-key dq-session-billing">
                        {spendView.extraActivityLine}
                      </span>
                    )}
                    {spendView.modelSplitLine && (
                      <span className="dq-provider-key dq-session-billing">
                        {spendView.modelSplitLine}
                      </span>
                    )}
                    {spendView.unmeteredLine && (
                      <span className="dq-provider-key dq-session-billing">
                        {spendView.unmeteredLine}
                      </span>
                    )}
                    {spendView.rollupLine && (
                      <span className="dq-provider-key dq-session-billing">
                        {spendView.rollupLine}
                      </span>
                    )}
                    {billingText && (
                      <span className="dq-provider-key dq-session-billing" title={t('session.card.billingTitle')}>
                        {billingText}
                      </span>
                    )}
                  </>
                )}
              </div>
            )}
            {(() => {
              // 测速读数的排他认领：传入全量卡片与真实的 state.providerKeyRefs，每条模型
              // 读数最多归属一张卡，没用过的卡片保持空白，绝不串台借用兄弟卡速度。
              const activeModelId = activeProvider && activeModel ? `${activeProvider}/${activeModel}` : undefined
              const cardSpeeds = cardSpeedsOf(
                displayedProviders,
                state.speed ?? [],
                state.providerKeyRefs,
                activeModelId,
              )
              return displayedProviders.map((p) => {
              const cardAlerts = providerAlertLines(p, state, t)
              const cardAlertCount = providerAlertCount(p, state)
              const isActiveCard = activeRowId !== '' && p.id === activeRowId
              const isDraggingThis = draggingCardId === p.id
              return (
              <div
                key={p.id}
                ref={(el) => {
                  if (el) cardRefs.current.set(p.id, el)
                  else cardRefs.current.delete(p.id)
                }}
                className={`dq-provider${cardAlertCount > 0 ? ' dq-provider--alert' : ''}${isActiveCard ? ' dq-provider--active' : ''}${isDraggingThis ? ' dq-provider--dragging' : ''}`}
              >
                <div className="dq-provider-head">
                  <span
                    className={`dq-drag-handle${displayedProviders.length < 2 ? ' dq-drag-handle--disabled' : ''}`}
                    title={displayedProviders.length >= 2 ? t('order.dragHint') : undefined}
                    aria-hidden="true"
                    onPointerDown={(e) => { onCardDragDown(e, p.id) }}
                    onPointerMove={onCardDragMove}
                    onPointerUp={onCardDragUp}
                    onPointerCancel={onCardDragCancel}
                  >⋮⋮</span>
                  <span className="dq-provider-name" title={p.label}>{p.label}</span>
                  {isActiveCard && (
                    <span className="dq-active-chip" title={modelFrom}>{t('provider.active')}</span>
                  )}
                  {(() => {
                    const speed = cardSpeeds[p.id]
                    if (speed === undefined) return null
                    if (speed.kind === 'batched') {
                      return <span className="dq-speed-chip dq-speed-chip--batched" title={`${t('speed.batchedTitle')}\n${speed.model}`}>{t('speed.batched.short')}</span>
                    }
                    if (speed.headline === undefined) return null
                    return (
                      <span className="dq-speed-chip" title={`${t('speed.title')}\n${speed.model}`}>
                        <span className={`dq-speed-chip-num ${toneClass(speedTone(speed.headline))}`}>{formatSpeed(speed.headline)}</span>
                        <span className="dq-speed-chip-unit">{t('speed.unit')}</span>
                      </span>
                    )
                  })()}
                  {cardAlertCount > 0 && (
                    <span className="dq-alert-chip" title={cardAlerts.join('\n')}>
                      {cardAlertCount > 1 ? `⚠ ${cardAlertCount}` : '⚠'}
                    </span>
                  )}
                  {p.status !== 'ok' && (
                    <span className={`dq-badge ${badgeClass(p.status)}`}>{t(`status.${p.status}` as LocaleKey)}</span>
                  )}
                  <button
                    type="button"
                    className="dq-btn dq-btn--ghost dq-probe"
                    disabled={busy || state.probing === p.id}
                    title={t('probe.title')}
                    onClick={() => { props.probe(p.id) }}
                  >
                    {state.probing === p.id ? '…' : t('probe.run')}
                  </button>
                </div>
                {state.probeResults[p.id] && (
                  <span className={`dq-probe-result ${state.probeResults[p.id]!.ok ? 'dq-probe-result--ok' : 'dq-probe-result--err'}`}>
                    {state.probeResults[p.id]!.ok
                      ? t('probe.ok', { ms: state.probeResults[p.id]!.ms })
                      : t('probe.fail', { message: redactSecrets(state.probeResults[p.id]!.message ?? '') })}
                  </span>
                )}
                {p.message && <span className="dq-provider-msg">{redactSecrets(p.message)}</span>}
                {(p.status !== 'ok' || state.probeResults[p.id]?.ok === false) && (() => {
                  const pr = state.probeResults[p.id]
                  const diag = classifyQuotaIssue({
                    id: p.id,
                    label: p.label,
                    status: p.status,
                    message: p.message,
                    via: p.via,
                    keyRef: p.keyRef,
                    probeOk: pr?.ok,
                    probeMs: pr?.ms,
                    probeMessage: pr?.message,
                  })
                  return (
                    <span className="dq-diag-hint">
                      {state.lang === 'en' ? diag.actionEn : diag.actionZh}
                    </span>
                  )
                })()}
                {(() => {
                  // 「去登录」只对重新登录能修好的失败显示；浏览器数据被系统拒绝
                  // 读取时点了也没用（诊断提示会改指「完全磁盘访问」）。
                  const loginish = p.status === 'error' && isLoginStateFailure(p.message)
                  if (!loginish || !state.loginFlows[p.id]) return null
                  return state.loginPending === p.id
                    ? <button type="button" className="dq-btn dq-btn--primary dq-login-btn" disabled={busy} onClick={() => { props.loginRetry(p.id) }}>{t('login.done')}</button>
                    : <button type="button" className="dq-btn dq-login-btn" onClick={() => { props.loginStart(p.id) }}>{t('login.go')}</button>
                })()}
                {p.items.length > 0 && (
                  <div className="dq-items">
                    {p.items.map((item, i) => {
                      const percent = item.percent !== undefined ? Math.max(0, Math.min(100, item.percent)) : undefined
                      const value = item.display ?? (
                        item.used !== undefined || item.limit !== undefined
                          ? `${item.used ?? '?'} / ${item.limit ?? '?'}`
                          : ''
                      )
                      const reset = resetText(item.resetAt, t)
                      const overThreshold = p.status === 'ok' && percent !== undefined && percent >= state.alertPercent
                      return (
                        <div key={`${item.label}-${i}`} className={`dq-item${overThreshold ? ' dq-item--alert' : ''}`}>
                          <span className="dq-item-label" title={item.label}>{item.label}</span>
                          {percent !== undefined
                            ? <span className="dq-item-bar"><span className={`dq-item-fill ${fillClass(percent)}`} style={{ width: `${String(percent)}%` }} /></span>
                            : <span className="dq-item-bar" style={{ background: 'transparent' }} />}
                          {(state.trends[`${p.id}::${item.label}`]?.length ?? 0) >= 3 && (
                            <svg
                              className="dq-item-spark"
                              viewBox="0 0 48 14"
                              width="48"
                              height="14"
                              aria-hidden="true"
                            >
                              <polyline
                                points={sparklinePoints(state.trends[`${p.id}::${item.label}`] ?? [], 48, 14)}
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.25"
                                strokeLinejoin="round"
                                strokeLinecap="round"
                              />
                            </svg>
                          )}
                          <span className="dq-item-value">
                            {value}
                            {percent !== undefined && item.remaining !== undefined && !value.includes('剩') && (
                              <span className="dq-item-sub"> {t('item.remaining', { n: item.remaining })}</span>
                            )}
                          </span>
                          {overThreshold && (
                            <span className="dq-item-alert" title={t('alert.usage', { label: p.label, item: item.label, percent: Math.round(percent ?? 0) })}>{'⚠'}</span>
                          )}
                          {reset && <span className="dq-item-reset">{reset}</span>}
                          {item.etaMinutes !== undefined && item.depletesBeforeReset !== false && !willResetBeforeEta(item.etaMinutes, item.resetAt, Date.now()) && (
                            <span className="dq-item-eta" title={t('eta.title')}>
                              {item.burnRatePerHour !== undefined ? `≈${item.burnRatePerHour}/h · ` : ''}{etaText(item.etaMinutes, t)}
                            </span>
                          )}
                          {p.status === 'ok' && !overThreshold && item.depletesBeforeReset === true && (
                            <span className="dq-item-pace" title={t('pace.warnTitle')}>
                              {t('pace.warn')}
                            </span>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
                {(() => {
                  const speed = cardSpeeds[p.id]
                  if (speed === undefined) return null
                  return <SpeedRow speed={speed} t={t} />
                })()}
              </div>
              )
            }) })()}

            <div className="dq-keys">
              <button type="button" className="dq-keys-toggle" onClick={() => { props.toggleKeys() }}>
                <span className="dq-keys-caret">{state.showKeys ? '▾' : '▸'}</span>
                {t('keys.title')}
                <span className="dq-keys-hint">{t('keys.hint')}</span>
              </button>
              {state.showKeys && (state.keyPlatforms.length > 0 ? state.keyPlatforms : [{ id: 'kimi', label: 'Kimi Code' }, { id: 'deepseek', label: 'DeepSeek' }, { id: 'zhipu', label: '智谱' }]).map((kp) => {
                const keyInfo = state.keys[kp.id]
                const configured = keyInfo?.configured
                const saving = state.savingKey === kp.id
                return (
                  <div key={kp.id} className="dq-key-row">
                    <label title={configured && keyInfo?.ref ? t('keys.configuredTitle', { ref: keyInfo.ref, source: sourceText(keyInfo.source, t) }) : t('keys.unconfiguredTitle')}>
                      {kp.label}
                      {kp.verification === 'verified' && <span className="dq-verify-ok" title={t('keys.verifiedTitle')}>✓</span>}
                      {kp.verification === 'community' && <span className="dq-verify-comm" title={t('keys.communityTitle')}>{t('keys.communityBadge')}</span>}
                    </label>
                    <input
                      className="dq-input"
                      type="password"
                      placeholder={configured ? t('keys.overridePlaceholder', { ref: keyInfo?.ref ?? '' }) : kp.id === 'volcark' ? t('keys.arkPlaceholder') : 'sk-...'}
                      value={state.drafts[kp.id] ?? ''}
                      onChange={(e) => { props.editKey(kp.id, e.currentTarget.value) }}
                    />
                    {keyInfo?.manual && (
                      <button type="button" className="dq-btn dq-btn--ghost" disabled={saving} title={t('keys.deleteTitle')} onClick={() => { props.removeKey(kp.id) }}>{t('keys.delete')}</button>
                    )}
                    <button
                      type="button"
                      className="dq-btn"
                      disabled={saving || !(state.drafts[kp.id] ?? '').trim()}
                      onClick={() => { props.saveKey(kp.id) }}
                    >
                      {saving ? '…' : t('keys.save')}
                    </button>
                  </div>
                )
              })}
               {state.showKeys && (
                 <span className="dq-keys-note">{t('keys.note')}</span>
               )}
             </div>

             <div className="dq-keys">
               {(() => {
                 const visibleCandidates = state.candidates.filter((c) => !state.ignoredCandidates.includes(c.id))
                 return (
                   <>
                     <button type="button" className="dq-keys-toggle" onClick={() => { props.toggleCustom() }}>
                       <span className="dq-keys-caret">{state.showCustom ? '▾' : '▸'}</span>
                       {t('custom.title')}
                       <span className="dq-keys-hint">
                         {state.providers.length > 0 && visibleCandidates.length > 0
                           ? t('custom.candidatesBadge', { n: visibleCandidates.length })
                           : t('custom.hint')}
                       </span>
                     </button>
                     {state.showCustom && state.providers.length > 0 && visibleCandidates.length > 0 && (
                       <div className="dq-diag-list">
                         {visibleCandidates.map((c) => (
                           <div key={c.id} className="dq-onboard-cand">
                             <span>{c.label}</span>
                             <span className="dq-custom-ref">{c.keyRef}</span>
                             <button type="button" className="dq-btn dq-btn--ghost" onClick={() => { props.prefillCandidate(c) }}>
                               {t('onboard.prefill')}
                             </button>
                             <button type="button" className="dq-btn dq-btn--ghost" onClick={() => { props.ignoreCandidate(c.id) }}>
                               {t('onboard.ignore')}
                             </button>
                           </div>
                         ))}
                       </div>
                     )}
                   </>
                 )
               })()}
               {state.showCustom && (
                 <>
                   {state.customPlatforms.map((cp) => (
                     <div key={cp.id} className="dq-key-row">
                       <label title={`${cp.endpoint} · ${cp.format}`}>{cp.label}</label>
                       <span className="dq-custom-ref">{cp.keyRef}</span>
                       <button type="button" className="dq-btn dq-btn--ghost" disabled={state.savingCustom} onClick={() => { props.removeCustom(cp.id) }}>{t('custom.remove')}</button>
                     </div>
                   ))}
                   <input className="dq-input" placeholder={t('custom.namePlaceholder')} value={state.customDraft.label} onChange={(e) => { props.editCustom('label', e.currentTarget.value) }} />
                   <input className="dq-input" placeholder={t('custom.endpointPlaceholder')} value={state.customDraft.endpoint} onChange={(e) => { props.editCustom('endpoint', e.currentTarget.value) }} />
                   <input className="dq-input" placeholder={t('custom.keyRefPlaceholder')} value={state.customDraft.keyRef} onChange={(e) => { props.editCustom('keyRef', e.currentTarget.value) }} />
                   {state.customDraft.format === 'newapi-account' && (
                     <>
                       <input className="dq-input" inputMode="numeric" placeholder={t('custom.userIdPlaceholder')} value={state.customDraft.userId} onChange={(e) => { props.editCustom('userId', e.currentTarget.value) }} />
                       <input className="dq-input" inputMode="numeric" placeholder={t('custom.quotaPerUnitPlaceholder')} value={state.customDraft.quotaPerUnit} onChange={(e) => { props.editCustom('quotaPerUnit', e.currentTarget.value) }} />
                     </>
                   )}
                   <div className="dq-key-row">
                     <select className="dq-input" value={state.customDraft.format} onChange={(e) => { props.editCustom('format', e.currentTarget.value) }}>
                       {(state.formats.length > 0 ? state.formats : ['openai-billing']).map((f) => <option key={f} value={f}>{f}</option>)}
                     </select>
                     <button
                       type="button"
                       className="dq-btn dq-btn--primary"
                       disabled={state.savingCustom || !state.customDraft.label.trim() || !state.customDraft.endpoint.trim() || !state.customDraft.keyRef.trim() || (state.customDraft.format === 'newapi-account' && (!/^[1-9]\d*$/.test(state.customDraft.userId.trim()) || !(Number(state.customDraft.quotaPerUnit) > 0)))}
                       onClick={() => { props.addCustom() }}
                     >
                       {state.savingCustom ? '…' : t('custom.add')}
                     </button>
                   </div>
                   <span className="dq-keys-note">{t('custom.note')}</span>
                 </>
               )}
             </div>

             <div className="dq-keys">
               {(() => {
                 const diagReport = buildDiagnosticReport(
                   state.providers.map((p) => {
                     const pr = state.probeResults[p.id]
                     return {
                       id: p.id,
                       label: p.label,
                       status: p.status,
                       message: p.message,
                       via: p.via,
                       keyRef: p.keyRef,
                       probeOk: pr?.ok,
                       probeMs: pr?.ms,
                       probeMessage: pr?.message,
                     }
                   }),
                   { lang: state.lang, exposeAgentTool: state.exposeAgentTool },
                 )
                 return (
                   <>
                     <button type="button" className="dq-keys-toggle" onClick={() => { props.toggleDiag() }}>
                       <span className="dq-keys-caret">{state.showDiag ? '▾' : '▸'}</span>
                       {t('diag.title')}
                       <span className="dq-keys-hint">{diagReport.verdictLine}</span>
                     </button>
                     {state.showDiag && (
                       <>
                         <div className="dq-key-row">
                           <span className="dq-diag-verdict">{diagReport.verdictLine}</span>
                           <button type="button" className="dq-btn dq-btn--ghost" style={{ marginLeft: 'auto' }} onClick={() => { props.copyDiagnostics() }}>
                             {state.diagCopied ? t('diag.copied') : t('diag.copy')}
                           </button>
                         </div>
                         {diagReport.entries.filter((e) => e.severity !== 'pass').length > 0 && (
                           <div className="dq-diag-list">
                             {diagReport.entries.filter((e) => e.severity !== 'pass').map((e) => (
                               <span key={e.id}>
                                 [{e.severity.toUpperCase()}] {e.label} ({e.code}): {state.lang === 'en' ? e.actionEn : e.actionZh}
                               </span>
                             ))}
                           </div>
                         )}
                         <label className="dq-diag-check">
                           <input
                             type="checkbox"
                             checked={state.exposeAgentTool}
                             onChange={(ev) => { props.setExposeAgentTool(ev.currentTarget.checked) }}
                           />
                           <span>{t('diag.exposeTool')}</span>
                         </label>
                         <span className="dq-keys-note">{t('diag.exposeToolHint')}</span>
                       </>
                     )}
                   </>
                 )
               })()}
             </div>
            {state.formError && <div className="dq-provider-msg" style={{ color: '#e74c3c' }}>{state.formError}</div>}
          </div>
          <div className={`dq-foot${state.providerOrder.length > 0 ? ' dq-foot--split' : ''}`}>
            <span>
              {state.refreshedAt
                ? t('panel.footer.refreshedAt', { time: new Date(state.refreshedAt).toLocaleString(state.lang === 'zh' ? 'zh-CN' : 'en-US') })
                : t('panel.footer.never')}
              {totalCount > 0 && (
                <span className="dq-foot-count">{t('panel.normalCount', { ok: okCount, total: totalCount })}</span>
              )}
            </span>
            {state.providerOrder.length > 0 && (
              <button
                type="button"
                className="dq-foot-reset"
                title={t('order.resetTitle')}
                onClick={() => { props.setProviderOrder([]) }}
              >
                {t('order.reset')}
              </button>
            )}
          </div>
        </div>
      )}
      {resolveEntryVisibility(state.displayMode, state.dockMountCount).showFloater && floater}
    </div>
  )
}
