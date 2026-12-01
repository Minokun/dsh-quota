import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createUsageAlertState,
  deserializeUsageAlertState,
  evaluateUsageAlerts,
  formatEtaSpan,
  lowLineFor,
  MAX_WINDOW_MS,
  mergeUsageToasts,
  RECOVER_CONFIRM_MS,
  sameWindow,
  serializeUsageAlertState,
  THRESHOLD_RECOVER_MARGIN,
  WINDOW_SAME_MS,
  type UsageAlert,
  type UsageAlertProvider,
  type UsageAlertState,
} from '../src/client/usage-alerts.ts'
import { translate, type TFn } from '../src/client/locale.ts'

const t: TFn = (key, params) => translate('zh', key, params)

const MIN = 60 * 1000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
/** Fixed "now" so window identities are stable: 2026-11-27 03:00Z. */
const T0 = Date.parse('2026-11-27T03:00:00Z')
/** A weekly window still running at T0 (resets 2026-12-04 03:00Z). */
const WEEK = '2026-12-04T03:00:00.000Z'
const WEEK_END = Date.parse(WEEK)

/** The configured red-badge line (default). Usage toasts key off "10% left", not this. */
const TH = 85

interface Reading {
  percent: number
  resetAt?: string
  /** Poll time; defaults to T0 + step minutes. */
  at?: number
  status?: string
}

function provider(items: UsageAlertProvider['items'], overrides: Partial<UsageAlertProvider> = {}): UsageAlertProvider {
  return { id: 'kimi', label: 'Kimi Code', status: 'ok', items, ...overrides }
}

/**
 * Drive ONE item through a reading sequence (one poll per reading, a minute apart
 * unless `at` says otherwise) and collect every toast with the step it fired at.
 */
function run(readings: Reading[], opts: { alertPercent?: number; state?: UsageAlertState } = {}) {
  let state = opts.state ?? createUsageAlertState()
  const fired: Array<UsageAlert & { step: number }> = []
  readings.forEach((r, step) => {
    const at = r.at ?? T0 + step * MIN
    const result = evaluateUsageAlerts(
      [provider([{ label: '周额度', percent: r.percent, resetAt: r.resetAt }], { status: r.status ?? 'ok' })],
      opts.alertPercent ?? TH,
      state,
      at,
    )
    state = result.state
    for (const a of result.alerts) fired.push({ ...a, step })
  })
  return { fired, kinds: fired.map((a) => a.kind), state }
}

/** The same reading `n` polls in a row, a minute apart, starting at `from`. */
function hold(percent: number, n: number, from: number, resetAt?: string): Reading[] {
  return Array.from({ length: n }, (_, i) => ({ percent, resetAt, at: from + i * MIN }))
}

/** Expand `[value, polls]` runs into readings. */
function runs(spec: Array<[number, number]>, resetAt?: string): Reading[] {
  return spec.flatMap(([percent, n]) => Array.from({ length: n }, () => ({ percent, resetAt })))
}

// ── 规则：见底 / 用完 / 已刷新 ───────────────────────────────────────────────

test('low fires the first time remaining drops under 10%, however far it keeps climbing', () => {
  // 只在「第一次低于 10%」提醒：正好剩 10% 不算低于；之后继续涨不再提醒。
  const { fired } = run([50, 89.99, 90, 90.01, 95, 99.99].map((percent) => ({ percent })))
  assert.deepEqual(fired.map((a) => [a.step, a.kind, a.percent]), [[3, 'low', 90.01]])
})

test('used up reminds once more after the low toast, then the window stays silent', () => {
  // 用户要求：低于 10% 提醒一次；关掉之后，真正用完时再提醒一次；之后不再弹。
  const { fired } = run(runs([[95, 1], [99, 1], [100, 8]], WEEK))
  assert.deepEqual(fired.map((a) => [a.kind, a.percent]), [['low', 95], ['exhausted', 100]])
})

test('first observation already used up is one toast, not two', () => {
  const { fired } = run(runs([[100, 3]], WEEK))
  assert.deepEqual(fired.map((a) => a.kind), ['exhausted'])
})

test('a closed toast never comes back while readings wander within the window', () => {
  // 记录在触发时就记账：点不点 ✕、读数在窗口内怎么走，都不会再弹。
  const { kinds } = run([95, 91, 100, 85, 99, 100, 92, 100].map((percent) => ({ percent, resetAt: WEEK })))
  assert.deepEqual(kinds, ['low', 'exhausted'])
})

test('a new quota window announces "refreshed" once, then may alert again', () => {
  const next = new Date(WEEK_END + 7 * DAY).toISOString()
  const at = (m: number): number => T0 + m * MIN
  const after = (m: number): number => WEEK_END + m * MIN
  const { fired } = run([
    { percent: 95, resetAt: WEEK, at: at(0) }, // low
    { percent: 100, resetAt: WEEK, at: at(1) }, // used up
    { percent: 3, resetAt: next, at: after(1) }, // window rolled over → refreshed
    { percent: 5, resetAt: next, at: after(2) },
    { percent: 40, resetAt: next, at: after(60) },
    { percent: 91, resetAt: next, at: after(120) }, // low again
    { percent: 100, resetAt: next, at: after(200) }, // used up again
    { percent: 2, resetAt: new Date(WEEK_END + 14 * DAY).toISOString(), at: after(7 * 24 * 60 + 1) }, // refreshed again
  ])
  assert.deepEqual(fired.map((a) => [a.step, a.kind, a.percent]), [
    [0, 'low', 95], [1, 'exhausted', 100], [2, 'refreshed', 3], [5, 'low', 91], [6, 'exhausted', 100], [7, 'refreshed', 2],
  ])
})

test('"refreshed" is announced once per window, however many polls see the recovered quota', () => {
  const next = new Date(WEEK_END + 7 * DAY).toISOString()
  const { kinds } = run([{ percent: 95, resetAt: WEEK }, ...hold(4, 40, WEEK_END + MIN, next)])
  assert.deepEqual(kinds, ['low', 'refreshed'])
})

test('an item that was never alerted stays silent across a window rollover', () => {
  const { kinds } = run([
    { percent: 50, resetAt: WEEK, at: T0 },
    { percent: 2, resetAt: new Date(WEEK_END + 7 * DAY).toISOString(), at: WEEK_END + MIN },
  ])
  assert.deepEqual(kinds, [])
})

// ── 回归：上游假低值 / 横跳 ─────────────────────────────────────────────────

test('upstream flapping between the real value and a bogus low is one toast (real devin 7-day readings)', () => {
  // 真实历史（$DSH_HOME/dsh-quota/history.json，11-27 09:37–10:47，10 分钟采样）：
  // magpie#devin::7 天窗口 0 → 91 → 91 → 91 → 0 → 0 → 91 → 91；再往前一晚是 86 ↔ 0
  // 来回跳十几轮，单次假 0 持续 17～55 分钟。旧规则把「读数 < 阈值 - 10」当成额度回来了
  // 并清掉提醒记录，于是每次弹回高值都再弹一次（当天回放 12 次）。
  const spec: Array<[number, number]> = [[91, 3], [0, 2], [91, 5], [0, 1], [91, 3], [0, 20], [91, 4], [0, 1], [91, 2], [0, 55], [91, 6], [95, 2], [100, 2]]
  const { fired, state } = run(runs(spec, '2026-11-29T08:00:00Z'))
  assert.deepEqual(fired.map((a) => [a.kind, a.percent]), [['low', 91], ['exhausted', 100]], 'one low, one used-up — and nothing for eleven flaps')
  assert.equal(state.recovering.size, 0, 'the snap-back cancelled the recovery timer')
})

test('credits flapping between 100% and 12% is one toast (real workbuddy readings)', () => {
  // 真实历史（11-26 21:33–11-27 10:37）：magpie#workbuddy::Credits 100 ↔ 12.11 横跳 9 轮。
  // 旧规则当天回放 10 次；真实轮询 60 秒一次只会更多。
  const spec: Array<[number, number]> = [[100, 20], [12.11, 4], [100, 10], [12.11, 9], [100, 8], [12.11, 2], [100, 10], [12.11, 3], [100, 30]]
  const { fired } = run(runs(spec, '2026-11-30T15:59:59Z'))
  assert.deepEqual(fired.map((a) => [a.kind, a.percent]), [['exhausted', 100]])
})

test('a bogus low that snaps back before the confirm dwell never counts as a refresh', () => {
  // 四轮「假 0 持续 59 分钟再弹回 95」：计时每次被回弹作废，累计 4 小时也不算刷新。
  const cycle = runs([[95, 1], [0, 59]], WEEK)
  const { kinds } = run([...cycle, ...cycle, ...cycle, ...cycle].map((r, i) => ({ ...r, at: T0 + i * MIN })))
  assert.deepEqual(kinds, ['low'])
})

test('a reading with a different resetAt is not a refresh while the alerted window is still running', () => {
  // 网关切到另一个账号：窗口标识变了，读数是那个账号的。已提醒的窗口还没到重置时间，
  // 一个没结束的窗口不可能已经被刷新——既不弹「已刷新」，也不替那个账号弹「已用完」。
  const earlier = new Date(WEEK_END - 2 * 60 * MIN).toISOString()
  const later = new Date(WEEK_END + 10 * DAY).toISOString()
  const { fired } = run([
    { percent: 95, resetAt: WEEK },
    { percent: 0, resetAt: earlier },
    { percent: 95, resetAt: WEEK },
    { percent: 100, resetAt: later },
    { percent: 0, resetAt: later },
    { percent: 95, resetAt: WEEK },
    { percent: 100, resetAt: WEEK }, // the real window is used up
  ])
  assert.deepEqual(fired.map((a) => [a.step, a.kind]), [[0, 'low'], [6, 'exhausted']])
})

test('a low that persists past the confirm dwell is confirmed as refreshed, re-arming the item', () => {
  // 已知边界：假低值连续撑过 RECOVER_CONFIRM_MS（3 小时）才会被当成刷新。
  const far = T0 + RECOVER_CONFIRM_MS + 2 * MIN
  const { fired } = run([
    { percent: 95, resetAt: WEEK, at: T0 },
    ...hold(0, 10, T0 + MIN, WEEK),
    ...hold(0, 5, far, WEEK),
    { percent: 96, resetAt: WEEK, at: far + 10 * MIN },
  ])
  assert.deepEqual(fired.map((a) => [a.kind, a.percent]), [['low', 95], ['refreshed', 0], ['low', 96]])
})

test('a same-window top-up is confirmed after the dwell and re-arms the item', () => {
  const at = (m: number): number => T0 + m * MIN
  const { fired } = run([
    { percent: 95, resetAt: WEEK, at: at(0) },
    { percent: 100, resetAt: WEEK, at: at(1) },
    ...hold(10, 3, at(2), WEEK), // topped up to 10%: timer starts at +2min
    ...hold(10, 5, at(RECOVER_CONFIRM_MS / MIN + 1), WEEK), // still recovered 3h later → confirmed
    { percent: 96, resetAt: WEEK, at: at(400) }, // re-armed → low again
  ])
  assert.deepEqual(fired.map((a) => [a.kind, a.percent]), [['low', 95], ['exhausted', 100], ['refreshed', 10], ['low', 96]])
})

test('real usage resuming after a top-up neither cancels nor starves the confirmation', () => {
  // 充值后额度被真实消耗：读数一路经过 20 → 60 → 79 → 84（远低于下跌前的 100，不是回弹），
  // 计时继续；确认发生在读数已回到恢复线之上的那一轮，下一次见底照常提醒。
  const at = (m: number): number => T0 + m * MIN
  const { fired } = run([
    { percent: 95, resetAt: WEEK, at: at(0) },
    { percent: 100, resetAt: WEEK, at: at(1) },
    ...hold(20, 61, at(2), WEEK), // +2 … +62
    ...hold(60, 50, at(63), WEEK), // +63 … +112
    { percent: 79, resetAt: WEEK, at: at(113) },
    { percent: 84, resetAt: WEEK, at: at(181) }, // 179 min: not yet
    { percent: 88, resetAt: WEEK, at: at(182) }, // 180 min since +2 → confirmed
    { percent: 96, resetAt: WEEK, at: at(200) },
  ])
  assert.deepEqual(fired.map((a) => [a.kind, a.percent]), [['low', 95], ['exhausted', 100], ['refreshed', 88], ['low', 96]])
})

test('an item without resetAt goes through the same cycle on sustained recovery', () => {
  const { fired } = run([
    { percent: 92, at: T0 },
    { percent: 100, at: T0 + MIN },
    ...hold(10, 3, T0 + 2 * MIN),
    ...hold(10, 5, T0 + RECOVER_CONFIRM_MS + MIN),
    { percent: 93, at: T0 + RECOVER_CONFIRM_MS + 10 * MIN },
  ])
  assert.deepEqual(fired.map((a) => [a.kind, a.percent]), [['low', 92], ['exhausted', 100], ['refreshed', 10], ['low', 93]])
})

test('readings hovering across the low line are one event, not ten', () => {
  const { kinds } = run([90.4, 89.6, 90.4, 89.6, 90.4, 89.7, 90.4, 89.8, 90.4, 89.9].map((percent) => ({ percent, resetAt: WEEK })))
  assert.deepEqual(kinds, ['low'])
})

// ── 阈值配置 ────────────────────────────────────────────────────────────────

test('a stricter alertPercent pushes the low line later; a looser one never moves it earlier than 10% left', () => {
  assert.equal(lowLineFor(TH), 90)
  assert.equal(lowLineFor(95), 95)
  assert.equal(lowLineFor(70), 90, 'never earlier than 10% left')
  assert.equal(lowLineFor(Number.NaN), 90)
  assert.equal(lowLineFor(500), 100)
  assert.deepEqual(run([92, 95, 95.5].map((percent) => ({ percent })), { alertPercent: 95 }).kinds, ['low'])
  assert.deepEqual(run([85, 90, 90.5].map((percent) => ({ percent })), { alertPercent: 70 }).kinds, ['low'])
})

// ── 窗口身份与抖动 ──────────────────────────────────────────────────────────

test('two same-provider windows never share a reminder key (agy-cli label collision)', () => {
  // 回归：网关返回 `Gemini · 7 days`(高) 与 `Claude & GPT · 7 days`(低)。旧标签把前缀丢掉、
  // 两条都变成「7 天窗口」共用一个 key，高值那条刚记下已提醒，同轮低值那条就把它清掉。
  const p: UsageAlertProvider = {
    id: 'magpie#agy-cli',
    label: 'Magpie · agy-cli',
    status: 'ok',
    items: [
      { label: 'Gemini 7 天窗口', percent: 95, resetAt: 'w-gemini' },
      { label: 'Claude & GPT 7 天窗口', percent: 20, resetAt: 'w-claude' },
    ],
  }
  let state = createUsageAlertState()
  const kinds: string[] = []
  for (let i = 0; i < 20; i++) {
    const r = evaluateUsageAlerts([p], TH, state, T0 + i * MIN)
    state = r.state
    kinds.push(...r.alerts.map((a) => a.kind))
  }
  assert.deepEqual(kinds, ['low'])
  const r = evaluateUsageAlerts([{ ...p, items: [p.items[0]!, { label: 'Claude & GPT 7 天窗口', percent: 91, resetAt: 'w-claude' }] }], TH, state, T0 + 20 * MIN)
  assert.deepEqual(r.alerts.map((a) => a.itemLabel), ['Claude & GPT 7 天窗口'], 'the other window still gets its own reminder')
})

test('an item that blinks out for one round does not re-fire when it comes back', () => {
  // 回归：magpie 每 30s 自己刷账号额度，刷失败的那一轮那张卡连 windows 都没有。
  let state = evaluateUsageAlerts([provider([{ label: '周额度', percent: 95, resetAt: WEEK }])], TH, createUsageAlertState(), T0).state
  state = evaluateUsageAlerts([provider([])], TH, state, T0 + MIN).state
  const r = evaluateUsageAlerts([provider([{ label: '周额度', percent: 96, resetAt: WEEK }])], TH, state, T0 + 2 * MIN)
  assert.equal(r.alerts.length, 0, 'same window: vanishing for a round is not a new window')
})

test('a real window rollover after the item vanished still fires', () => {
  let state = evaluateUsageAlerts([provider([{ label: '周额度', percent: 95, resetAt: WEEK }])], TH, createUsageAlertState(), T0).state
  state = evaluateUsageAlerts([provider([])], TH, state, T0 + MIN).state
  const r = evaluateUsageAlerts([provider([{ label: '周额度', percent: 97, resetAt: new Date(WEEK_END + 7 * DAY).toISOString() }])], TH, state, WEEK_END + HOUR)
  assert.deepEqual(r.alerts.map((a) => [a.kind, a.percent]), [['low', 97]], 'the new window is already low: it gets its own reminder')
})

test('resetAt jitter of a few seconds is the same window, not a new one', () => {
  // 回归：真实误弹证据 —— localStorage 里同一张 Codex 30 天窗口同时存在
  // `…T16:47:11+08:00` 与 `…T16:47:12+08:00` 两个窗口标识。
  let state = evaluateUsageAlerts([provider([{ label: '30 天窗口', percent: 100, resetAt: '2026-12-10T16:47:11+08:00' }])], TH, createUsageAlertState(), T0).state
  for (const resetAt of ['2026-12-10T16:47:12+08:00', '2026-12-10T16:47:11+08:00', '2026-12-10T16:47:13+08:00']) {
    const r = evaluateUsageAlerts([provider([{ label: '30 天窗口', percent: 100, resetAt }])], TH, state, T0 + MIN)
    assert.equal(r.alerts.length, 0)
    state = r.state
  }
})

test('sameWindow tolerates drift only up to the window tolerance', () => {
  const a = '2026-12-10T16:47:11+08:00'
  const at = Date.parse(a)
  const edge = new Date(at + WINDOW_SAME_MS).toISOString()
  const beyond = new Date(at + WINDOW_SAME_MS + 1000).toISOString()
  assert.equal(sameWindow(a, '2026-12-10T16:47:12+08:00'), true)
  assert.equal(sameWindow(a, edge), true, 'exactly WINDOW_SAME_MS apart still merges')
  assert.equal(sameWindow(a, beyond), false, 'beyond tolerance is a different window')
  assert.equal(sameWindow('static', 'static'), true)
  assert.equal(sameWindow('static', a), false)
  assert.equal(sameWindow(undefined, undefined), true)
})

test('repeated one-second drift never accumulates into a new window', () => {
  // 回归：同一张 100% 的 Codex 窗口因 resetsAt 每次 +1s 被当成新窗口，抖一次弹一次。
  const base = Date.parse('2026-12-10T16:47:11+08:00')
  const steps = Math.ceil((WINDOW_SAME_MS * 3) / 1000)
  let state = createUsageAlertState()
  let fires = 0
  for (let i = 0; i < steps; i++) {
    const resetAt = new Date(base + i * 1000).toISOString()
    const r = evaluateUsageAlerts([provider([{ label: '30 天窗口', percent: 100, resetAt }])], TH, state, T0 + i * MIN)
    state = r.state
    fires += r.alerts.length
  }
  assert.equal(fires, 1, 'only the first round fires')
})

test('an absurdly distant resetAt cannot pin the record forever', () => {
  // 安全阀：窗口的重置时间远在天边（> MAX_WINDOW_MS）时不享受「尚未结束」保护，
  // 否则上游把订阅到期日当成 resetAt 就会让条目永远只提醒一次。
  const far = new Date(T0 + 100 * DAY).toISOString()
  assert.ok(Date.parse(far) - T0 > MAX_WINDOW_MS)
  const { kinds } = run([{ percent: 95, resetAt: far }, { percent: 97, resetAt: WEEK }])
  assert.deepEqual(kinds, ['low', 'low'])
})

test('marks of windows that ended over a week ago are pruned', () => {
  const state = createUsageAlertState()
  state.marks.set('kimi::周额度', { low: new Set(['2026-10-01T00:00:00.000Z', WEEK]), exhausted: new Set(), refreshed: new Set() })
  const r = evaluateUsageAlerts([provider([{ label: '周额度', percent: 10, resetAt: WEEK }])], TH, state, T0)
  assert.deepEqual([...r.state.marks.get('kimi::周额度')!.low], [WEEK])
})

test('platforms that are not ok, and non-finite readings, are ignored', () => {
  const r = evaluateUsageAlerts([
    provider([{ label: '周额度', percent: 99 }], { status: 'error' }),
    provider([{ label: '5 小时窗口', percent: Number.NaN }, { label: '月额度', percent: undefined as unknown as number }]),
  ], TH, createUsageAlertState(), T0)
  assert.equal(r.alerts.length, 0)
})

// ── 纯函数与持久化 ──────────────────────────────────────────────────────────

test('evaluate is pure: inputs and the previous state stay untouched', () => {
  const state = createUsageAlertState()
  state.marks.set('kimi::周额度', { low: new Set([WEEK]), exhausted: new Set(), refreshed: new Set() })
  state.recovering.set('kimi::周额度', { since: T0 - MIN, windowId: WEEK, preDrop: undefined })
  state.lastPercent.set('kimi::周额度', 10)
  const snapshot = serializeUsageAlertState(state)
  const items = [{ label: '周额度', percent: 96, resetAt: WEEK }]
  const r = evaluateUsageAlerts([provider(items)], TH, state, T0)
  assert.equal(serializeUsageAlertState(state), snapshot, 'previous state untouched')
  assert.notEqual(r.state, state)
  assert.notEqual(r.state.marks.get('kimi::周额度'), state.marks.get('kimi::周额度'), 'marks are cloned, not shared')
  assert.equal(items[0]!.percent, 96, 'providers untouched')
})

test('serialization round-trips the whole state and rejects garbage', () => {
  const state = createUsageAlertState()
  state.marks.set('a::b', { low: new Set(['w1']), exhausted: new Set(['w1']), refreshed: new Set() })
  state.recovering.set('a::b', { since: 5, windowId: 'w1', preDrop: 95 })
  state.recovering.set('c::d', { since: 6, windowId: 'static', preDrop: undefined })
  state.lastPercent.set('a::b', 42)
  const back = deserializeUsageAlertState(serializeUsageAlertState(state))
  assert.deepEqual(back, state)
  assert.equal(deserializeUsageAlertState('{oops'), undefined)
  assert.equal(deserializeUsageAlertState('{"v":9}'), undefined)
  const partial = deserializeUsageAlertState(JSON.stringify({
    v: 3,
    marks: [['a::b', { low: ['w1', 3], exhausted: 'x', refreshed: null }], ['e::f', 7]],
    recovering: [['a::b', { since: 'x' }], ['c::d', { since: 1, windowId: 'static', preDrop: 'y' }]],
    lastPercent: [['a::b', 'x'], ['g::h', 7]],
  }))
  assert.deepEqual(partial, {
    marks: new Map([['a::b', { low: new Set(['w1']), exhausted: new Set(), refreshed: new Set() }]]),
    recovering: new Map([['c::d', { since: 1, windowId: 'static', preDrop: undefined }]]),
    lastPercent: new Map([['g::h', 7]]),
  })
})

test('v1/v2 state migrates: windows already shown under the old rule stay quiet (no burst after upgrade)', () => {
  const v2 = JSON.stringify({
    v: 2,
    lastPercent: [['magpie#devin::7 天窗口', 95], ['magpie#workbuddy::Credits', 100], ['kimi::周额度', 88]],
    shown: [['magpie#devin::7 天窗口', '2026-11-29T08:00:00Z'], ['magpie#workbuddy::Credits', '2026-11-30T15:59:59Z'], ['kimi::周额度', WEEK]],
    firedEta: [],
  })
  const r = evaluateUsageAlerts([
    { id: 'magpie#devin', label: 'Magpie · Devin', status: 'ok', items: [{ label: '7 天窗口', percent: 95, resetAt: '2026-11-29T08:00:00Z' }] },
    { id: 'magpie#workbuddy', label: 'Magpie · WorkBuddy', status: 'ok', items: [{ label: 'Credits', percent: 100, resetAt: '2026-11-30T15:59:59Z' }] },
    { id: 'kimi', label: 'Kimi Code', status: 'ok', items: [{ label: '周额度', percent: 91, resetAt: WEEK }] },
  ], TH, deserializeUsageAlertState(v2)!, T0)
  assert.deepEqual(r.alerts, [], 'already low / used up under the old rule: nothing re-fires on upgrade')
})

test('v1 state (firedEta as strings, keys containing @) migrates and keeps holding the same window', () => {
  const v1 = JSON.stringify({
    v: 1,
    lastPercent: [['magpie#codex/952718180@qq.com::30 天窗口', 100]],
    shown: [['magpie#codex/952718180@qq.com::30 天窗口', '2026-12-10T16:47:11+08:00']],
    firedEta: ['magpie#codex/952718180@qq.com::30 天窗口@2026-12-10T16:47:11+08:00'],
  })
  const state = deserializeUsageAlertState(v1)!
  assert.deepEqual(state.marks.get('magpie#codex/952718180@qq.com::30 天窗口'), {
    low: new Set(['2026-12-10T16:47:11+08:00']),
    exhausted: new Set(['2026-12-10T16:47:11+08:00']),
    refreshed: new Set(),
  })
  const r = evaluateUsageAlerts([{
    id: 'magpie#codex/952718180@qq.com',
    label: 'Magpie · Codex · free',
    status: 'ok',
    items: [{ label: '30 天窗口', percent: 100, resetAt: '2026-12-10T16:47:12+08:00' }],
  }], TH, state, T0)
  assert.equal(r.alerts.length, 0, 'migrated state still suppresses the same window')
})

// ── 可见列表 ────────────────────────────────────────────────────────────────

test('mergeUsageToasts keeps one toast per item: a new event replaces the old one, dismissed toasts stay gone, TTL hides the rest', () => {
  const low: UsageAlert = { key: 'kimi::周额度', kind: 'low', providerId: 'kimi', providerLabel: 'Kimi Code', itemLabel: '周额度', percent: 95 }
  const other: UsageAlert = { key: 'zhipu::5 小时窗口', kind: 'low', providerId: 'zhipu', providerLabel: 'Zhipu', itemLabel: '5 小时窗口', percent: 93 }
  const first = mergeUsageToasts([], [low, other], T0)
  assert.deepEqual(first.map((a) => [a.key, a.kind, a.at]), [['kimi::周额度', 'low', T0], ['zhipu::5 小时窗口', 'low', T0]])
  // 用完：替换同一条目正在显示的见底 toast，不叠第二条。
  const second = mergeUsageToasts(first, [{ ...low, kind: 'exhausted', percent: 100 }], T0 + MIN)
  assert.deepEqual(second.map((a) => [a.key, a.kind]), [['kimi::周额度', 'exhausted'], ['zhipu::5 小时窗口', 'low']])
  // 本轮没有新事件：原样保留。
  assert.deepEqual(mergeUsageToasts(second, [], T0 + 2 * MIN), second)
  // 用户点 ✕（不在可见列表里）：之后的轮询不会把它加回来。
  const dismissed = second.filter((a) => a.key !== 'kimi::周额度')
  assert.deepEqual(mergeUsageToasts(dismissed, [], T0 + 3 * MIN).map((a) => a.key), ['zhipu::5 小时窗口'])
  // 超过 TTL（10 分钟）自动收起。
  assert.deepEqual(mergeUsageToasts(second, [], T0 + 11 * MIN).map((a) => a.key), ['kimi::周额度'], 'the escalated toast was stamped a minute later')
  assert.deepEqual(mergeUsageToasts(second, [], T0 + 12 * MIN), [])
})

test('formatEtaSpan mirrors the panel eta granularity in both locales', () => {
  assert.equal(formatEtaSpan(23, t), '约 23 分钟')
  assert.equal(formatEtaSpan(90, t), '约 1.5 小时')
  assert.equal(formatEtaSpan(3000, (key, params) => translate('en', key, params)), '~2.1 d')
})

test('constants line up: recover line sits 10 points under the low line', () => {
  assert.equal(lowLineFor(TH) - THRESHOLD_RECOVER_MARGIN, 80)
})
