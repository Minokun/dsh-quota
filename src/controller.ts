/**
 * QuotaController: refresh all platform snapshots (direct API-key adapters +
 * MCP fallback adapters) and persist the result into the `quota` settings
 * namespace for the browser panel. API keys are read from the DSH credentials
 * domain (falling back to process environment), so the panel never handles
 * secrets.
 * @module dsh-quota/controller
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Config, CustomHttpPlatform, CustomMcpPlatform, LoginFlow, ProviderSnapshot, QuotaItem } from './config.ts'
import { EMPTY_CURRENT_MODEL, KEY_REFS } from './config.ts'
import { CATALOG_EXTRA, CUSTOM_FORMATS, DIRECT_ADAPTERS, FORMATS, assertPublicHttpsUrl, customHttpFetch, opendesignVelaControlKey, type DirectAdapter, type VerificationTier } from './direct.ts'
import { computeUntrackedCandidates, type CandidatePlatform } from './onboarding.ts'
import {
  DEEPSEEK_ACCOUNT_LABEL,
  DEEPSEEK_ACCOUNT_REF,
  accountRetryFailure,
  compactAccountFailure,
  fetchDeepSeekAccountItems,
  readDeepSeekAccountToken,
} from './deepseek-account.ts'
import { burnInsight, itemKey, mergeHistory, recordSamples, spendInsight, type HistoryMap } from './insights.ts'
import { dropCoveredBigmodelMcpRow } from './bigmodel-subscription.ts'
import { historyFilePath, loadHistoryFile, saveHistoryFile } from './history-file.ts'
import { MCP_ADAPTERS, customAdapter, runMcpAdapter, selectConfiguredAdapters, type McpAdapter } from './mcp.ts'
import { fetchSubscriptionRows } from './subscription.ts'
import { MAGPIE_PLATFORM_ID, dropDuplicateSubscriptionRows, fetchMagpieRows, magpieRowForModel } from './magpie.ts'
import { ARK_AK_REFS, ARK_LABEL, ARK_PLATFORM_ID, ARK_SK_REFS, arkKeyPairError, fetchArkRows, fetchArkUsage, parseArkKeyPair, resolveArkKeyPair } from './ark.ts'
import { platformForProvider } from './platform-map.ts'
import type { QuotaStateStore } from './state-store.ts'
import type { ModelSpeedSummary } from './speed-sampler.ts'
import type { LedgerWireSnapshot } from './session-ledger.ts'
import { rankHeadlineItems } from './window-rank.ts'
import { buildDiagnosticReport, type DiagnosticReport } from './diagnostics.ts'

export type { QuotaStateStore } from './state-store.ts'

/** How long one provider may take before it is marked failed. */
const PROVIDER_TIMEOUT_MS = 20000

/** Delay before the in-refresh retry of a transiently-failed provider fetch. */
const FETCH_RETRY_DELAY_MS = 2000

/** 刷新失败后的自动补刷节奏：30s 起步、指数退避、上限 4 分钟。 */
const FAILURE_RETRY_BASE_MS = 30000
const FAILURE_RETRY_MAX_MS = 240000

/** 样本落盘节流：刷新默认 5 分钟一轮，磁盘不必跟得那么勤。 */
const HISTORY_SAVE_MIN_GAP_MS = 60 * 1000

/** 手动排序最多记多少个平台组（防止异常客户端把配置撑大）。 */
const MAX_PROVIDER_ORDER = 200

/** 网络抖动/限流/5xx 值得当场重试一次；401/403 等鉴权错误重试无意义。 */
function isTransientFailure(message: string): boolean {
  // 供应商用 HTTP 200 + 业务码表达鉴权失败（智谱 code 1000/1001、限频 1002），
  // 不会命中下面的 4xx 判断，会白白多打一次失效 key。鉴权类一律不重试；
  // 限频（1002）仍算可重试。
  if (/upstream code 100[01]\b|身份验证失败/i.test(message)) return false
  return !/^HTTP 4\d\d/.test(message) || /^HTTP (408|429)/.test(message)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Built-in login pages for the known MCP platforms (config loginFlows override). */
const DEFAULT_LOGIN_URLS: Record<string, string> = {
  scnet: 'https://www.scnet.cn/',
  qianwen: 'https://bailian.console.aliyun.com/',
  bigmodel: 'https://open.bigmodel.cn/',
  tokenrouter: 'https://www.tokenrouter.tech/login',
  supawriter: 'https://supawriter.sevnday.com/',
}

/** CDP port for login flows that need cookie extraction afterwards. */
const LOGIN_CHROME_PORT = 9229

const execFileAsync = promisify(execFile)

/** Open a URL in the default browser (or a CDP-enabled Chrome for cookie flows). */
function openUrl(url: string, debugChrome: boolean): void {
  if (process.platform === 'darwin') {
    if (debugChrome) {
      execFile('open', ['-na', 'Google Chrome', '--args', `--remote-debugging-port=${LOGIN_CHROME_PORT}`, '--user-data-dir=/tmp/dsh-quota-login', url], () => undefined)
      return
    }
    execFile('open', [url], () => undefined)
    return
  }
  if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', url], () => undefined)
    return
  }
  execFile('xdg-open', [url], () => undefined)
}

/** The DSH default-model selection (agent-default-model settings namespace). */
export interface DefaultModelSelection {
  provider: string
  model: string
}

/** One DSH model provider (llm-pi-ai), for platform correspondence. */
export interface LlmProviderInfo {
  id: string
  /** displayName ?? id. */
  label: string
  /** apiKeyEnv credential ref (may be absent on keyless providers). */
  keyRef?: string
  /** Custom providers only (built-ins keep theirs internal). */
  baseURL?: string
  /** Wire protocol of a custom provider (`anthropic-messages`, `openai-completions`, …); decides how the `/models` liveness probe authenticates. */
  api?: string
}

/**
 * The liveness request for a provider without a quota row: a model list is
 * free on every gateway. Anthropic-protocol routes (`api: anthropic-messages`)
 * list models at `<base>/v1/models` and authenticate with `x-api-key` +
 * `anthropic-version`; everything else keeps the OpenAI-style `<base>/models`
 * with a bearer token. A base that already ends in `/v1` is not doubled.
 */
export function livenessRequest(baseURL: string, key: string, api?: string): { url: string; headers: Record<string, string> } {
  const base = baseURL.replace(/\/+$/, '')
  if (api === 'anthropic-messages') {
    return {
      url: `${base}${/\/v1$/.test(base) ? '' : '/v1'}/models`,
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    }
  }
  return { url: `${base}/models`, headers: { Authorization: `Bearer ${key}` } }
}

/**
 * Map a model-provider id (llm-pi-ai) onto a quota platform id.
 *
 * 唯一真表在 `platform-map.ts`：浏览器半边也要用它认领「当前在用」的卡片，
 * 各存一份副本曾导致 `ark → volcark` 只加在 Host 这一侧，面板置顶静默失效。
 * 这里 import 进来本地用，同时原样再导出（调用方与测试都不用改）。
 */
export { platformForProvider }

/** One credential ref a DSH model provider adds on top of a platform's catalog refs. */
export interface PlatformRefHint {
  /** The provider's `apiKeyEnv` credential reference. */
  ref: string
  /** Model-provider id that declares the ref (rendered as the card's account tag). */
  provider: string
}

/**
 * Extra credential refs for one direct platform: every DSH model provider that
 * maps onto the same platform (`deepseek-official` plus a hand-declared
 * `deepseek-b` route, say) contributes its own `apiKeyEnv`, so a second
 * account on the same platform renders as its own card instead of being
 * invisible. A provider whose custom `baseURL` does not share the adapter's
 * official origin is skipped on purpose — a third-party
 * OpenAI/DeepSeek-compatible gateway must not be queried against the official
 * balance endpoint with that gateway's key.
 * @param adapter - the direct platform adapter whose row is being resolved.
 * @param providers - DSH model providers (id + optional apiKeyEnv + baseURL).
 * @returns refs beyond the adapter's own, each tagged with its provider id,
 *   in provider order and deduplicated by ref.
 */
export function platformRefHints(
  adapter: DirectAdapter,
  providers: readonly LlmProviderInfo[],
  endpointOverrides?: Record<string, string>,
): PlatformRefHint[] {
  // Admin-only endpoints (OpenAI/Anthropic organization keys) never take a
  // normal model-provider key as an extra account.
  if (adapter.extraRefsFromProviders === false) return []
  const known = new Set([...adapter.keyRefs, ...adapter.envKeys])
  const origins = new Set(adapter.origins ?? [])
  const overrideRaw = endpointOverrides?.[adapter.id]?.trim()
  if (overrideRaw) {
    try {
      const safe = assertPublicHttpsUrl(overrideRaw)
      origins.add(new URL(safe).origin)
    } catch { /* invalid override is surfaced on fetch, never weakens origin guard */ }
  }
  const out: PlatformRefHint[] = []
  for (const lp of providers) {
    if (!lp.keyRef || known.has(lp.keyRef)) continue
    if (platformForProvider(lp.id) !== adapter.id) continue
    if (lp.baseURL !== undefined && origins.size > 0) {
      let origin: string | undefined
      try {
        origin = new URL(lp.baseURL).origin
      } catch {
        origin = undefined
      }
      if (origin === undefined || !origins.has(origin)) continue
    }
    known.add(lp.keyRef)
    out.push({ ref: lp.keyRef, provider: lp.id })
  }
  return out
}

/**
 * Card label for one resolved ref: extra account rows append their
 * model-provider id (`DeepSeek · deepseek-b`) so two cards on the same
 * platform stay tellable apart; catalog refs keep the bare platform label.
 * @param base - the label the adapter/catalog produced.
 * @param ref - the credential ref the row resolved.
 * @param hints - extra refs the platform accepted (from {@link platformRefHints}).
 * @returns the row label.
 */
export function refRowLabel(base: string, ref: string, hints: readonly PlatformRefHint[]): string {
  const hint = hints.find((h) => h.ref === ref)
  return hint === undefined ? base : `${base} · ${hint.provider}`
}

/**
 * 平台别名：配置了某家的模型供应商时，同厂的其他额度行也一并放行
 * （如 glm/zhipu 模型 → 智谱 Coding Plan 直连行 + BigModel 账户余额 MCP 行）。
 */
const PLATFORM_ALIASES: Record<string, string[]> = {
  zhipu: ['bigmodel'],
}

/** Compact window tag for the pill: "5 小时窗口"→5h, "周额度"→周, "300m 窗口"→300m. */
function shortTag(label: string): string {
  if (/5\s*小时/.test(label)) return '5h'
  const m = label.match(/(\d+)\s*m\b/)
  if (m) return `${m[1]}m`
  if (/本周|周/.test(label)) return '周'
  if (/月/.test(label)) return '月'
  return ''
}

/**
 * 按 DSH 模型选择框的供应商展示顺序（`orderModelProviders` 口径）对额度行做基线排序：
 * `deepseek-account` 第一 → `deepseek-official` 第二 → 其余按 `llmProviders` 顺序；
 * 不在模型列表里的纯额度卡（独立私有 key / 本地订阅兜底 / 纯 MCP）保持原相对次序排在末尾。
 * `llmProviders` 为空时原样返回。
 */
export function sortByDshModelOrder(
  providers: readonly ProviderSnapshot[],
  llmProviders: readonly LlmProviderInfo[],
  providerKeyRefs: Record<string, string>,
): ProviderSnapshot[] {
  if (llmProviders.length === 0 || providers.length < 2) return [...providers]
  const tier = (id: string): number => (id === 'deepseek-account' ? 0 : id === 'deepseek-official' ? 1 : 2)
  const orderedLlm = [...llmProviders].sort((a, b) => tier(a.id) - tier(b.id))
  const refRank = new Map<string, number>()
  const idRank = new Map<string, number>()
  const platformRank = new Map<string, number>()
  orderedLlm.forEach((lp, idx) => {
    const ref = providerKeyRefs[lp.id] ?? lp.keyRef
    if (ref && !refRank.has(ref)) refRank.set(ref, idx)
    const probeId = `probe#${lp.id}`
    if (!idRank.has(probeId)) idRank.set(probeId, idx)
    const platform = platformForProvider(lp.id)
    if (platform && !platformRank.has(platform)) platformRank.set(platform, idx)
  })
  const fallback = orderedLlm.length
  const rankOf = (p: ProviderSnapshot): number => {
    if (p.keyRef !== undefined) {
      const byRef = refRank.get(p.keyRef)
      if (byRef !== undefined) return byRef
    }
    const byId = idRank.get(p.id)
    if (byId !== undefined) return byId
    const base = p.id.startsWith('probe#') ? p.id : (p.id.split('#')[0] ?? p.id)
    return platformRank.get(base) ?? fallback
  }
  return providers
    .map((provider, index) => ({ provider, index, rank: rankOf(provider) }))
    .sort((a, b) => (a.rank === b.rank ? a.index - b.index : a.rank - b.rank))
    .map((entry) => entry.provider)
}

/** One-line quota summary for the pill: up to two headline windows joined by " · ". */
function summarize(snapshot: ProviderSnapshot): string {
  if (snapshot.status !== 'ok') return ''
  const head = (item: QuotaItem): string | undefined => {
    // 百分比优先（带 %），其次货币/文本 display（自带符号），最后裸计数。
    const value = item.percent !== undefined
      ? `剩${Math.max(0, Math.round(100 - item.percent))}%`
      : item.display ?? (item.remaining !== undefined ? `剩${item.remaining}` : undefined)
    if (value === undefined) return undefined
    const tag = shortTag(item.label)
    return tag ? `${tag} ${value}` : value
  }
  // Coding Plan 有多个窗口（5h/周…）时按紧迫度优先（重置前耗尽 > 占用率高 > 短周期），最多两条。
  const parts = rankHeadlineItems(snapshot.items)
    .map(head)
    .filter((v): v is string => Boolean(v))
    .slice(0, 2)
  return parts.join(' · ')
}

/** One resolved API key and where it came from. */
export interface ResolvedKey {
  value: string
  /** The credential ref / env var name that supplied the value. */
  ref: string
  /** Source layer (file / env / project-env / user-env). */
  source: string
}

/**
 * Read a platform's API key: every credential ref in order (these mirror the
 * `apiKeyEnv` names DSH's model providers use, so keys already added to DSH
 * are picked up automatically), then the process environment.
 */
async function resolveKey(credentials: CredentialProvider | undefined, refs: string[], envKeys: string[]): Promise<ResolvedKey | undefined> {
  if (credentials) {
    for (const ref of refs) {
      if (!ref) continue
      const resolved = await credentials.resolve(credentialRef(ref))
      if (resolved?.value) return { value: resolved.value, ref, source: resolved.source }
    }
  }
  for (const envKey of envKeys) {
    const v = process.env[envKey]?.trim()
    if (v) return { value: v, ref: envKey, source: 'env' }
  }
  return undefined
}

/** The face the HTTP layer and the agent tool share. */
export interface QuotaControllerFace {
  /** Current panel state from the settings namespace. */
  state(): Config
  /** Refresh every platform snapshot; returns the new state. */
  refresh(): Promise<Config>
  /** Store one platform API key into the credentials domain. */
  saveKey(platform: string, key: string): Promise<void>
  /** Remove one platform API key from the credentials domain. */
  removeKey(platform: string): Promise<void>
  /** Describe configured keys (never the values): which ref supplies each platform. */
  keyStatus(): Promise<Record<string, { configured: boolean; source?: string; ref?: string; manual?: boolean }>>
  /** Platforms the panel's key manager covers (every direct/API-key row). */
  keyPlatforms(): Array<{ id: string; label: string; verification?: VerificationTier; defaultEndpoint?: string }>
  /** Add one user-declared HTTP platform (persisted in the namespace). */
  addHttpPlatform(platform: CustomHttpPlatform): Promise<void>
  /** Remove one user-declared HTTP platform by id. */
  removeHttpPlatform(id: string): Promise<void>
  /** Persist the panel's manual card order (platform group keys, see client/panel-order.ts). */
  setProviderOrder(order: string[]): Promise<void>
  /** Login flows known to the panel: platform id → login page URL. */
  loginUrls(): Record<string, string>
  /** Open a platform's login page (CDP-enabled Chrome when the flow needs cookies). */
  loginStart(platform: string): Promise<void>
  /** User confirms login done: run the flow's afterLogin hook, then refresh. */
  loginDone(platform: string): Promise<Config>
  /** One-shot connectivity probe for one platform card (latency + error). */
  probe(platform: string): Promise<{ ok: boolean; ms: number; message?: string }>
  /**
   * 挂上被动测速的取数回调（Host 侧采样器提供）。面板 /status 每次都会
   * 调它取最新读数，所以这里只存函数、不缓存结果。
   * @param source - 返回逐模型测速结论的回调。
   */
  setSpeedSource(source: () => ModelSpeedSummary[]): void
  /** 当前逐模型测速结论（面板 /status 每次现取）。 */
  speed(): ModelSpeedSummary[]
  /** 挂上会话/今日增量账本快照回调（Host 侧事件账本提供）。 */
  setLedgerSource?(source: () => LedgerWireSnapshot): void
  /** 当前会话账本与今日三层汇总快照。 */
  ledger?(): LedgerWireSnapshot | undefined
  /** Toggle whether `quota_refresh` is exposed to the LLM Agent toolset. */
  setExposeAgentTool?(enabled: boolean): Promise<void>
  /** Build a secret-redacted structured diagnostic report for the current state. */
  diagnostics?(lang?: 'zh' | 'en'): DiagnosticReport
  /** Untracked public-HTTPS DSH model providers eligible for 2-click onboarding. */
  untrackedCandidates?(): CandidatePlatform[]
  /** Set or clear a built-in adapter's HTTPS endpoint override (SSRF-validated). */
  setEndpointOverride?(platformId: string, url: string): Promise<void>
}

export class QuotaController implements QuotaControllerFace {
  private readonly ctx: Context
  private readonly store: QuotaStateStore
  private readonly getCredentials: () => CredentialProvider | undefined
  private readonly getCustomPlatforms: () => CustomMcpPlatform[]
  private readonly getDefaultModel: () => DefaultModelSelection | undefined
  private readonly getProviders: () => LlmProviderInfo[]
  private readonly getDshMcpServers: () => Set<string> | undefined

  constructor(ctx: Context, store: QuotaStateStore, getCredentials: () => CredentialProvider | undefined, getCustomPlatforms: () => CustomMcpPlatform[] = () => [], getDefaultModel: () => DefaultModelSelection | undefined = () => undefined, getProviders: () => LlmProviderInfo[] = () => [], getDshMcpServers: () => Set<string> | undefined = () => undefined) {
    this.ctx = ctx
    this.store = store
    this.getCredentials = getCredentials
    this.getCustomPlatforms = getCustomPlatforms
    this.getDefaultModel = getDefaultModel
    this.getProviders = getProviders
    this.getDshMcpServers = getDshMcpServers
    ctx.effect(() => () => {
      if (this.retryTimer !== undefined) clearTimeout(this.retryTimer)
    })
  }

  /** 被动测速取数回调（Host 采样器挂上；未挂时面板不显示测速行）。 */
  private speedSource: (() => ModelSpeedSummary[]) | undefined

  /** @inheritdoc */
  setSpeedSource(source: () => ModelSpeedSummary[]): void {
    this.speedSource = source
  }

  /** 当前逐模型测速结论；旧版 Host 没挂回调时为空数组。 */
  speed(): ModelSpeedSummary[] {
    try {
      return this.speedSource?.() ?? []
    } catch {
      return []
    }
  }

  private ledgerSource: (() => LedgerWireSnapshot) | undefined

  /** @inheritdoc */
  setLedgerSource(source: () => LedgerWireSnapshot): void {
    this.ledgerSource = source
  }

  /** @inheritdoc */
  ledger(): LedgerWireSnapshot | undefined {
    try {
      return this.ledgerSource?.()
    } catch {
      return undefined
    }
  }

  private agentToolListener: ((enabled: boolean) => void) | undefined

  /** Bind the Host tool-sync listener so toggling `exposeAgentTool` applies immediately. */
  setAgentToolListener(fn: (enabled: boolean) => void): void {
    this.agentToolListener = fn
  }

  /** Persist `exposeAgentTool` and immediately mount/unmount `quota_refresh`. */
  async setExposeAgentTool(enabled: boolean): Promise<void> {
    await this.patch({ exposeAgentTool: enabled })
    this.agentToolListener?.(enabled)
  }

  /** Build a secret-redacted structured diagnostic report (including skipped relay routes). */
  diagnostics(lang: 'zh' | 'en' = 'zh'): DiagnosticReport {
    const s = this.state()
    const skippedRoutes: Array<{ id: string; reasonZh: string; reasonEn: string }> = []
    for (const lp of this.getProviders()) {
      const mapped = platformForProvider(lp.id)
      if (!mapped || !lp.baseURL) continue
      const adapter = [...DIRECT_ADAPTERS, ...CATALOG_EXTRA].find((a) => a.id === mapped)
      if (!adapter?.origins?.length) continue
      try {
        const origin = new URL(lp.baseURL).origin
        const overrideUrl = s.endpointOverrides?.[adapter.id]
        const allowed = new Set(adapter.origins)
        if (overrideUrl) {
          try { allowed.add(new URL(overrideUrl).origin) } catch { /* ignore */ }
        }
        if (!allowed.has(origin)) {
          skippedRoutes.push({
            id: lp.id,
            reasonZh: `baseURL (${origin}) 非官方域名，已按安全边界跳过官方余额接口（可在「自定义平台」一键接入）`,
            reasonEn: `baseURL (${origin}) is a third-party gateway; skipped official balance endpoint by design (add under Custom Platforms)`,
          })
        }
      } catch { /* ignore malformed baseURL */ }
    }
    return buildDiagnosticReport(s.providers, {
      lang,
      exposeAgentTool: s.exposeAgentTool === true,
      skippedRoutes,
    })
  }

  /** Untracked public-HTTPS DSH model providers eligible for 2-click custom card setup. */
  untrackedCandidates(): CandidatePlatform[] {
    const s = this.state()
    return computeUntrackedCandidates(
      this.getProviders(),
      [...DIRECT_ADAPTERS, ...CATALOG_EXTRA],
      s.httpPlatforms ?? [],
      s.endpointOverrides ?? {},
    )
  }

  /** Validate via `assertPublicHttpsUrl` and persist/clear a built-in adapter URL override. */
  async setEndpointOverride(platformId: string, rawUrl: string): Promise<void> {
    const id = platformId.trim()
    const builtin = [...DIRECT_ADAPTERS, ...CATALOG_EXTRA].find((a) => a.id === id)
    if (!builtin) throw new Error(`未知内置平台：${id}`)
    const next = { ...(this.state().endpointOverrides ?? {}) }
    const trimmed = rawUrl.trim()
    if (!trimmed) {
      Reflect.deleteProperty(next, id)
    } else {
      next[id] = assertPublicHttpsUrl(trimmed)
    }
    await this.patch({ endpointOverrides: next })
    await this.refresh()
  }

  /** In-flight refresh, for the single-flight guard. */
  private inFlight: Promise<Config> | undefined
  /** 失败后自动补刷的定时器与退避序号。 */
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private retryAttempt = 0
  /** 是否已把落盘样本合并进内存（只在启动后第一次刷新时读一次磁盘）。 */
  private historyLoaded = false
  /** 上次样本落盘时间（节流用）。 */
  private lastHistorySaveAt = 0

  /**
   * 失败看门狗：本轮出现 error 行（或整轮抛错）时安排一次提前补刷，
   * 指数退避到 4 分钟封顶；全部恢复则清零。周期刷新之外的自愈通道，
   * 网络抖动不再要等到下一个 5 分钟周期。
   */
  private scheduleFailureRetry(hasError: boolean): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    if (!hasError) {
      this.retryAttempt = 0
      return
    }
    const delay = Math.min(FAILURE_RETRY_BASE_MS * 2 ** this.retryAttempt, FAILURE_RETRY_MAX_MS)
    this.retryAttempt += 1
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      void this.refresh()
    }, delay)
    this.retryTimer.unref?.()
  }

  /** Refresh every platform; concurrent callers share one in-flight round trip. */
  async refresh(): Promise<Config> {
    if (this.inFlight) return this.inFlight
    const run = this.doRefresh()
    this.inFlight = run
    try {
      return await run
    } finally {
      if (this.inFlight === run) this.inFlight = undefined
    }
  }

  /**
   * 显示门槛：只查询/显示 DSH 模型配置（llm-pi-ai 供应商）对应的平台——
   * 按供应商 id 映射平台（含别名），或按供应商的 apiKeyEnv 精确对应
   * （自定义供应商 id 也能命中）。返回 undefined 表示主机未上报模型
   * 供应商（旧版本/headless 组合），此时不加门槛、保持旧行为。
   * 用户在面板里显式添加的自定义平台不受此门槛限制。
   */
  private activePlatformGate(): { platforms: Set<string>; refs: Set<string> } | undefined {
    const providers = this.getProviders()
    if (providers.length === 0) return undefined
    const platforms = new Set<string>()
    const refs = new Set<string>()
    for (const lp of providers) {
      const platform = platformForProvider(lp.id)
      if (platform) {
        platforms.add(platform)
        for (const alias of PLATFORM_ALIASES[platform] ?? []) platforms.add(alias)
      }
      if (lp.keyRef) refs.add(lp.keyRef)
    }
    return { platforms, refs }
  }

  /**
   * One card for the signed-in DeepSeek account's wallet.
   *
   * 账号钱包和 API-key 钱包是两回事：`DEEPSEEK_API_KEY` 可能是别人账号的
   * key，查出来的是别人的余额。这张卡只认登录态（`x-dsh-auth-token`），
   * 所以它显示的一定是「当前登录的这个账号」的钱。
   *
   * 失败时绝不退化成 ¥0：拿不到就报错（登录过期说清楚要重新登录），
   * 因为「钱包是 0」和「没读到钱包」对用户是完全不同的信息。
   * @param token - 已解析出的账号 grant token。
   * @returns 账号卡片快照（成功或带原因的失败）。
   */
  private async deepseekAccountJob(token: string): Promise<ProviderSnapshot> {
    const id = `deepseek#${DEEPSEEK_ACCOUNT_REF}`
    const label = `DeepSeek · ${DEEPSEEK_ACCOUNT_LABEL}`
    const ok = (items: QuotaItem[]): ProviderSnapshot => ({
      id, label, status: 'ok', via: 'api', keyRef: DEEPSEEK_ACCOUNT_REF, keySource: 'account', items,
    })
    const fail = (message: string): ProviderSnapshot => ({
      id, label, status: 'error', message, via: 'api', keyRef: DEEPSEEK_ACCOUNT_REF, keySource: 'account', items: [],
    })
    const read = async (): Promise<QuotaItem[]> =>
      fetchDeepSeekAccountItems(token, AbortSignal.timeout(PROVIDER_TIMEOUT_MS))
    try {
      return ok(await read())
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 401 = 登录态失效，与「没配 key」是两码事，别让用户去翻凭证设置。
      if (/^HTTP 401/.test(message)) return fail('DeepSeek 账号登录已失效，请在 DSH 账号页重新登录')
      if (!isTransientFailure(message)) return fail(compactAccountFailure(message))
      await sleep(FETCH_RETRY_DELAY_MS)
      try {
        return ok(await read())
      } catch (retryError) {
        // 保留首次的 5xx：只报重试超时会把「平台 502」这条最有用的线索吞掉。
        return fail(accountRetryFailure(message, retryError instanceof Error ? retryError.message : String(retryError)))
      }
    }
  }

  /**
   * Built-in MCP adapters restricted to the servers DSH's composition
   * declares (plus user-declared custom platforms, which are themselves DSH
   * config). A built-in platform whose server DSH does not run is not
   * queried at all, so it cannot produce a phantom failure row. On top of
   * that, the model-provider gate keeps only platforms DSH models actually
   * use — MCP servers registered for agent tools alone no longer surface.
   */
  private mcpAdapters(): McpAdapter[] {
    const builtinIds = new Set(MCP_ADAPTERS.map((a) => a.id))
    const custom = this.getCustomPlatforms()
      .filter((p) => p.id && p.label && p.tools.length > 0 && !builtinIds.has(p.id))
      .map(customAdapter)
    const gate = this.activePlatformGate()
    const builtins = selectConfiguredAdapters(MCP_ADAPTERS, this.getDshMcpServers())
      .filter((a) => gate === undefined || gate.platforms.has(a.id))
    return [...builtins, ...custom]
  }

  /** Current panel state (composition defaults before the first refresh). */
  state(): Config {
    return this.store.get()
  }

  /** Patch the panel state (the host store decides persistence). */
  private async patch(patch: Partial<Config>): Promise<void> {
    await this.store.update(patch)
  }

  /**
   * 把磁盘上的样本缓存合并进内存（启动后第一次刷新执行一次）。新版 dsh 的
   * 运行时快照只在内存里，不读回这份缓存的话，每次重启「近 7 天实测」都得
   * 从头再攒，永远给不出日均。
   */
  private async ensureHistoryLoaded(): Promise<void> {
    if (this.historyLoaded) return
    this.historyLoaded = true
    const persisted = await loadHistoryFile(historyFilePath())
    if (Object.keys(persisted).length === 0) return
    const merged = mergeHistory((this.state().history ?? {}) as HistoryMap, persisted)
    await this.patch({ history: merged })
  }

  /** 落盘样本缓存（节流；失败静默——缓存丢了只是重新积累，面板照常工作）。 */
  private persistHistory(history: HistoryMap): void {
    const now = Date.now()
    if (now - this.lastHistorySaveAt < HISTORY_SAVE_MIN_GAP_MS) return
    this.lastHistorySaveAt = now
    void saveHistoryFile(historyFilePath(), history).catch(() => undefined)
  }

  /** Custom HTTP platforms as direct adapters (built-in catalog ids win). */
  private customHttpAdapters(): DirectAdapter[] {
    const builtinIds = new Set([...DIRECT_ADAPTERS, ...CATALOG_EXTRA].map((a) => a.id))
    return this.state().httpPlatforms
      .filter((p) => p.id && p.endpoint && !builtinIds.has(p.id))
      .map((p): DirectAdapter => ({
        id: p.id,
        label: p.label,
        keyRefs: [p.keyRef],
        envKeys: [p.keyRef],
        fetch: customHttpFetch(p),
      }))
  }

  /**
   * 把 vela（Open Design）登录态里的控制面 key 同步进 DSH 凭证域。
   *
   * 为什么要有这一步：查 OD 额度需要 `vela_ctrl_…`，而这把 key 只由 vela 的
   * 设备授权签发、任何网页都不显示——要求用户手抄既不现实，重新登录后还会
   * 轮换。既然本机已经登录了 Open Design，就直接复用那份登录态：每次刷新
   * 对比一次，变了就写回 `OPENDESIGN_CONTROL_KEY`，于是「在 OD 里重新登录」
   * 就等于「面板恢复」。
   *
   * 失败策略：读不到登录态（没装 / 没登录）或凭证服务不可写时静默跳过——这是
   * 常态而非错误，面板会以 missing-key 说明「需要先登录 Open Design」。
   * @param credentials - DSH 凭证服务（不可用时直接跳过）。
   */
  private async syncOpendesignKey(credentials: CredentialProvider | undefined): Promise<void> {
    if (!credentials) return
    const vela = opendesignVelaControlKey()
    if (vela === undefined) return
    try {
      const current = await credentials.resolve(credentialRef('OPENDESIGN_CONTROL_KEY'))
      if (current?.value === vela) return
      await credentials.set(credentialRef('OPENDESIGN_CONTROL_KEY'), vela)
      this.ctx.logger.info('quota: OpenDesign 控制面 key 已从 vela 登录态同步')
    } catch (error) {
      this.ctx.logger.warn(`quota: OpenDesign key 同步失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Every direct adapter: pinned + auto-discovered catalog + user-declared. */
  private allDirectAdapters(): DirectAdapter[] {
    return [...DIRECT_ADAPTERS, ...CATALOG_EXTRA, ...this.customHttpAdapters()]
  }

  /** Refresh body (single-flight wrapper is `refresh`). Failures stay per platform. */
  private async doRefresh(): Promise<Config> {
    await this.patch({ refreshing: true })
    const startedAt = new Date().toISOString()
    // Magpie 的多行共用同一个凭证引用（MAGPIE_GATEWAY_KEY），靠 apiKeyEnv
    // 认领「当前在用」只会命中本机第一行；模型 id 的 provider 前缀才准，
    // 所以本轮查到的 magpie 行单独留一份给下面 currentModel 用。
    let magpieRowsForModel: ProviderSnapshot[] = []
    try {
      const credentials = this.getCredentials()
      const tools = this.ctx.get('tools')

      // OpenDesign 的额度 key 复用 vela 登录态（见方法注释）：放在最前面，
      // 后面 resolveKey 才拿得到。
      await this.syncOpendesignKey(credentials)

      // 同平台多账号：除了适配器自带的引用，还要把「映射到同一平台的 DSH
      // 模型供应商」各自声明的 apiKeyEnv 并进来（例如自定义路由 deepseek-b →
      // DEEPSEEK_B_API_KEY），第二个账号才会单独成卡而不是整行消失。卡片标签
      // 追加供应商 id，同一平台并排两张卡才分得清谁是谁。
      const llmProviders = this.getProviders()
      const endpointOverrides = this.state().endpointOverrides ?? {}

      // One ROW PER RESOLVED REF: two accounts on the same platform (e.g.
      // ZAI_CODING_CN_API_KEY + ZHIPU_API_KEY, or DEEPSEEK_API_KEY +
      // DEEPSEEK_B_API_KEY via a second DSH provider route) render as two
      // cards, and the model→platform correspondence can key on the exact ref.
      //
      // `suffixRef` forces every row to carry its ref: once the signed-in
      // ACCOUNT card sits beside the key cards (two different DeepSeek
      // wallets), a bare "DeepSeek" label no longer says whose money it is.
      const runDirect = async (adapter: DirectAdapter, pinned: boolean, hints: readonly PlatformRefHint[] = [], suffixRef = false): Promise<ProviderSnapshot[]> => {
        const labelOf = (base: string, ref: string): string => {
          const tagged = refRowLabel(base, ref, hints)
          return suffixRef && tagged === base ? `${base} · ${ref}` : tagged
        }
        const keys: ResolvedKey[] = []
        const seen = new Set<string>()
        for (const ref of [...adapter.keyRefs, ...adapter.envKeys, ...hints.map((hint) => hint.ref)]) {
          if (seen.has(ref)) continue
          seen.add(ref)
          const key = await resolveKey(credentials, [ref], [ref])
          if (key) keys.push(key)
        }
        if (keys.length === 0) {
          if (!pinned) return [] // auto-discovered rows stay hidden without a key
          return [{
            id: adapter.id,
            label: adapter.label,
            status: 'missing-key',
            message: adapter.id === 'opendesign'
              ? '需要先登录 Open Design（vela CLI / 桌面版）才能查额度；登录后本插件自动复用该登录态，不用手填 key'
              : '未找到 API key（DSH 凭证与环境变量均无）',
            via: 'api',
            items: [],
          }]
        }
        // `suffixRef` 也强制加后缀：账号卡在场时，key 卡必须自带 ref 才区分得开。
        const multi = keys.length > 1 || suffixRef
        const endpointOverride = endpointOverrides[adapter.id]
        return Promise.all(keys.map(async (key): Promise<ProviderSnapshot> => {
          const id = multi ? `${adapter.id}#${key.ref}` : adapter.id
          const label = labelOf(adapter.label, key.ref)
          const decorateCommunityError = (raw: string): string =>
            adapter.verification === 'community' && !/^接口地址/.test(raw)
              ? `${raw}（社区契约适配，若上游接口已变更欢迎提交脱敏响应修复）`
              : raw
          const fail = (message: string): ProviderSnapshot => ({
            id,
            label,
            status: 'error',
            message: decorateCommunityError(message),
            via: 'api',
            keyRef: key.ref,
            keySource: key.source,
            items: [],
          })
          try {
            const snapshot = await adapter.fetch(key.value, AbortSignal.timeout(PROVIDER_TIMEOUT_MS), { endpointOverride })
            return { ...snapshot, id, label: labelOf(snapshot.label, key.ref), keyRef: key.ref, keySource: key.source }
          } catch (error) {
            // 网络抖动/限流/5xx 当场重试一次（鉴权错误与 SSRF 拦截重试无意义）。
            const message = error instanceof Error ? error.message : String(error)
            if (!isTransientFailure(message) || /^接口地址/.test(message)) return fail(message)
            await sleep(FETCH_RETRY_DELAY_MS)
            try {
              const snapshot = await adapter.fetch(key.value, AbortSignal.timeout(PROVIDER_TIMEOUT_MS), { endpointOverride })
              return { ...snapshot, id, label: labelOf(snapshot.label, key.ref), keyRef: key.ref, keySource: key.source }
            } catch (retryError) {
              return fail(retryError instanceof Error ? retryError.message : String(retryError))
            }
          }
        }))
      }

      const customHttp = this.customHttpAdapters()

      // 模型供应商门槛：内置直连平台也只在 DSH 模型配置用到时才查询
      // （按平台 id 或按供应商 apiKeyEnv 命中）；用户显式添加的自定义
      // 平台保持 pinned，不受门槛限制。
      const gate = this.activePlatformGate()
      const directVisible = (a: DirectAdapter): boolean =>
        gate === undefined || gate.platforms.has(a.id) || [...a.keyRefs, ...a.envKeys].some((r) => gate.refs.has(r))

      // DeepSeek 登录态钱包（见 deepseek-account.ts）：账号路由与 API-key 路由
      // 是两个钱包，别人的 key 查出来的是别人的余额。登录了就单独成卡，
      // 并且排在最前 —— 当前模型走账号路由时，认领必须命中这张。
      const accountToken = await readDeepSeekAccountToken(credentials)
      const deepseekInPlay = gate === undefined || gate.platforms.has('deepseek')
      const showDeepseekAccount = accountToken !== undefined && deepseekInPlay

      const directJobs = [
        ...showDeepseekAccount ? [this.deepseekAccountJob(accountToken)] : [],
        // Built-ins are all auto-discovered now: no key → no row. Only
        // user-declared custom platforms stay pinned (explicit user intent).
        ...DIRECT_ADAPTERS.filter(directVisible).map((a) => runDirect(
          a,
          false,
          platformRefHints(a, llmProviders, endpointOverrides),
          // 账号卡在场时，DeepSeek 的 key 卡必须自报 ref，否则「DeepSeek」
          // 这张卡看不出是哪个账号的钱包。
          showDeepseekAccount && a.id === 'deepseek',
        )),
        // OpenDesign 是唯一「钉住」的目录平台：DSH 里配了 opendesign 供应商却
        // 没登录 vela 时，用户需要看到一句「要先登录 Open Design」，而不是
        // 卡片凭空消失（额度 key 只能由 vela 登录签发）。
        ...CATALOG_EXTRA.filter(directVisible).map((a) => runDirect(a, a.id === 'opendesign', platformRefHints(a, llmProviders, endpointOverrides))),
        ...customHttp.map((a) => runDirect(a, true)),
      ]

      const mcpJobs = tools
        ? this.mcpAdapters().map(async (adapter) => {
            try {
              return await runMcpAdapter(tools as ToolRuntime, adapter)
            } catch (error) {
              return {
                id: adapter.id,
                label: adapter.label,
                status: 'error' as const,
                message: error instanceof Error ? error.message : String(error),
                via: 'mcp' as const,
                items: [],
              }
            }
          })
        : this.mcpAdapters().map(async (adapter): Promise<ProviderSnapshot> => ({
            id: adapter.id,
            label: adapter.label,
            status: 'missing-mcp',
            message: '工具运行时不可用',
            via: 'mcp',
            items: [],
          }))

      const jobs: Array<Promise<ProviderSnapshot | ProviderSnapshot[]>> = [...directJobs, ...mcpJobs]
      const settled = await Promise.allSettled(jobs)
      // Optional rows stay hidden: unregistered MCP servers never reach the
      // panel; direct jobs yield one row PER RESOLVED REF (multi-account).
      const providers = settled
        .flatMap((s) => {
          if (s.status !== 'fulfilled') {
            return [{
              id: 'unknown',
              label: '未知平台',
              status: 'error' as const,
              message: s.reason instanceof Error ? s.reason.message : String(s.reason),
              items: [],
            }]
          }
          return Array.isArray(s.value) ? s.value : [s.value]
        })
        .filter((p) => p.status !== 'missing-mcp')

      // 智谱 BigModel 的 MCP 行（读浏览器登录态）本轮失败、而它的订阅有效期与
      // 余额已由 API-key 直连行给出时，这张失败行让位——否则它会一直挂着
      // 「登录状态已过期 / 去登录」，可宿主没有磁盘权限时登录多少次都没用。
      providers.splice(0, providers.length, ...dropCoveredBigmodelMcpRow(providers))

      // 订阅制平台（Claude Code / Codex OAuth）：与 DSH 模型配置无关，
      // 不走 activePlatformGate 门槛——本地有登录凭证就显示，无凭证整行
      // 隐藏（自动发现语义）。查询带 60s TTL 缓存兜底，看门狗退避补刷
      // 不会把这两个限流端点打爆。
      const subscriptionRows = await fetchSubscriptionRows()

      // Magpie 本机网关（见 magpie.ts）：一次 GET 出多行，本机接了几个账号
      // 就有几行。与订阅行同属自动发现——网关在跑就显示，没跑就整行隐藏，
      // 交给下面 `/models` 探活兜底。走模型供应商门槛：DSH 没配 magpie /
      // magpie-anthropic / magpie-responses 就不查。
      let magpieRows: ProviderSnapshot[] = []
      if (gate === undefined || gate.platforms.has(MAGPIE_PLATFORM_ID)) {
        magpieRows = await fetchMagpieRows()
        providers.push(...magpieRows)
        magpieRowsForModel = magpieRows
      }

      // 订阅行最后并入，并让与 magpie 重复的那张让位：两边读的是同一份
      // `~/.codex/auth.json`，而 magpie 带代理与 token 续期，直连那条在需要
      // 代理的网络里只会变红。magpie 没查到该账号时内置行照旧保留。
      providers.push(...dropDuplicateSubscriptionRows(subscriptionRows, magpieRows))

      // 火山方舟（AK/SK 控制面 OpenAPI，见 ark.ts）：与订阅行一样按本地
      // 凭据自动发现——有 AK/SK 才查；没有就整行隐藏，交给下面 DSH 模型
      // 供应商的 /models 探活兜底（同一平台 id，有额度行时探活自动跳过）。
      // 模型供应商门槛照常生效：DSH 没配 ark 供应商就不查。
      if (gate === undefined || gate.platforms.has(ARK_PLATFORM_ID)) {
        providers.push(...await fetchArkRows({ credentials }))
      }

      // DSH 模型供应商：id → apiKeyEnv（供 pill 精确对应平台卡片）。
      const providerKeyRefs: Record<string, string> = {}
      for (const lp of llmProviders) if (lp.keyRef) providerKeyRefs[lp.id] = lp.keyRef
      // 账号路由没有 apiKeyEnv，但它确实对应一张卡（账号钱包）。给它一个
      // 合成 ref，面板/摘要才能精确认领这张卡，而不是落到平台第一行——
      // 那一行可能正好是别人 key 的卡。
      if (showDeepseekAccount && llmProviders.some((lp) => lp.id === 'deepseek-account')) {
        providerKeyRefs['deepseek-account'] = DEEPSEEK_ACCOUNT_REF
      }

      // DSH 当前默认模型 → 先按 apiKeyEnv 精确对应卡片（同平台多号也准），
      // 再退回到名称模糊匹配 → 一句话额度摘要（pill 展示）。
      const dm = this.getDefaultModel()
      let currentModel = EMPTY_CURRENT_MODEL
      if (dm?.provider) {
        const platform = platformForProvider(dm.provider)
        const ref = providerKeyRefs[dm.provider]
        // Magpie 行先按模型 id 的 provider 前缀认领（`codex/gpt-5.6-terra`
        // → `magpie#codex`）：同一个网关 Key 下所有 magpie 行共用 ref，
        // 按 ref 找只会命中本机第一行，摘要就写错了账号。
        const magpieRow = platform === MAGPIE_PLATFORM_ID ? magpieRowForModel(magpieRowsForModel, dm.model) : undefined
        const row = magpieRow
          ?? (ref ? providers.find((p) => p.keyRef === ref) : undefined)
          ?? (platform ? providers.find((p) => p.id === platform || p.id.startsWith(`${platform}#`)) : undefined)
        currentModel = { provider: dm.provider, model: dm.model, platform: row?.id ?? platform, summary: row ? summarize(row) : '' }
      }

      // 没有任何额度行对应的模型供应商（如别人分享的 key / 自建网关）：
      // 免费探一下 /models 活性，明示"该平台无 API-key 额度接口"。
      const matchedRow = (lp: LlmProviderInfo): boolean => {
        if (lp.keyRef && providers.some((p) => p.keyRef === lp.keyRef)) return true
        const platform = platformForProvider(lp.id)
        return Boolean(platform) && providers.some((p) => p.id === platform || p.id.startsWith(`${platform}#`))
      }
      for (const lp of llmProviders) {
        if (!lp.keyRef || !lp.baseURL || matchedRow(lp)) continue
        const key = await resolveKey(credentials, [lp.keyRef], [lp.keyRef])
        if (!key) continue
        const rowId = `probe#${lp.id}`
        const baseURL = lp.baseURL
        const liveness = livenessRequest(baseURL, key.value, lp.api)
        const probeOnce = async (): Promise<Response> => fetch(liveness.url, {
          headers: liveness.headers,
          signal: AbortSignal.timeout(8000),
        })
        try {
          const resp = await probeOnce().catch(async (): Promise<Response> => {
            // 抖动当场重试一次再认输。
            await sleep(FETCH_RETRY_DELAY_MS)
            return probeOnce()
          })
          // 火山方舟的「在线」保留简短可操作提示（套餐用量需 AK/SK）；其余探活成功行
          // 下方已有「模型服务 · 在线」，不再重复打解释文字。
          const probeNote = platformForProvider(lp.id) === ARK_PLATFORM_ID
            ? '套餐用量需配置火山引擎 AK/SK（ARK_API_KEY 仅可探活）'
            : undefined
          providers.push(resp.ok
            ? { id: rowId, label: lp.label, status: 'ok', via: 'api', keyRef: key.ref, keySource: key.source, ...(probeNote ? { message: probeNote } : {}), items: [{ label: '模型服务', display: '在线' }] }
            : { id: rowId, label: lp.label, status: 'error', via: 'api', keyRef: key.ref, keySource: key.source, message: `探测失败 HTTP ${resp.status}`, items: [] })
        } catch (error) {
          providers.push({ id: rowId, label: lp.label, status: 'error', via: 'api', keyRef: key.ref, keySource: key.source, message: `探测失败：${error instanceof Error ? error.message : String(error)}`, items: [] })
        }
      }

      // 默认按 DSH 模型选择框的供应商顺序排列基线快照（客户端拿到自定义拖拽顺序
      // 或网关组内模型列表后再在其上细化），保证欢迎页与工具输出也一致。
      const orderedSnapshot = sortByDshModelOrder(providers, llmProviders, providerKeyRefs)
      providers.splice(0, providers.length, ...orderedSnapshot)

      // 时序采样 → 消耗速率 + 预估剩余时长：先把本轮数值并入历史（采样
      // 间隔 ≥10 分钟，重置级跳变立即记），再按条目形态分流：
      // - 余额型（只有 remaining，没有 percent/used）：日历日均口径
      //   （近 7 天实测降幅，闲置时间也算进分母）→ 近 7 天消耗 + 余额 ETA；
      // - 窗口/用量型（percent 或 used）：当前窗口段平均速率 → 窗口 ETA。
      await this.ensureHistoryLoaded()
      const now = Date.now()
      const history = recordSamples((this.state().history ?? {}) as HistoryMap, providers, now)
      for (const p of providers) {
        if (p.status !== 'ok') continue
        for (const item of p.items) {
          const series = history[itemKey(p.id, item.label)] ?? []
          if (item.percent === undefined && item.used === undefined && item.remaining !== undefined) {
            const spend = spendInsight(series, item, now)
            if (spend) {
              item.burnRatePerHour = spend.ratePerHour
              item.etaMinutes = spend.etaMinutes
              item.weeklySpent = spend.weeklySpent
              item.spendWindowMs = spend.spanMs
            }
            continue
          }
          const insight = burnInsight(series, item, now)
          if (insight) {
            item.burnRatePerHour = insight.ratePerHour
            if (insight.etaMinutes !== undefined) item.etaMinutes = insight.etaMinutes
            else delete item.etaMinutes
            if (insight.depletesBeforeReset !== undefined) item.depletesBeforeReset = insight.depletesBeforeReset
            else delete item.depletesBeforeReset
          }
        }
      }

      const state: Config = { ...this.state(), refreshedAt: startedAt, refreshing: false, providers, currentModel, providerKeyRefs, history }
      await this.patch({ refreshedAt: startedAt, refreshing: false, providers, currentModel, providerKeyRefs, history })
      this.persistHistory(history)
      // 有失败行就安排提前补刷（退避到 4 分钟封顶），全绿则清零。
      this.scheduleFailureRetry(providers.some((p) => p.status === 'error'))
      return state
    } catch (error) {
      const state: Config = { ...this.state(), refreshedAt: startedAt, refreshing: false }
      await this.patch({ refreshing: false })
      this.scheduleFailureRetry(true)
      return state
    }
  }

  /** Which ref a manual save for this platform writes to: the pinned three keep plugin-private refs (deleting them can never break DSH model routing); catalog extras and custom platforms write their shared ref so DSH model providers pick the key up too. */
  private writeRefFor(platform: string): string | undefined {
    const priv = KEY_REFS[platform as keyof typeof KEY_REFS]
    if (priv) return priv
    const adapter = this.allDirectAdapters().find((a) => a.id === platform)
    return adapter?.keyRefs[0]
  }

  /** Platforms the panel's key manager covers: every direct (API-key) row. */
  keyPlatforms(): Array<{ id: string; label: string; verification?: VerificationTier; defaultEndpoint?: string }> {
    return [
      ...this.allDirectAdapters().map((a) => ({
        id: a.id,
        label: a.label,
        ...(a.verification ? { verification: a.verification } : {}),
        ...(a.defaultEndpoint ? { defaultEndpoint: a.defaultEndpoint } : {}),
      })),
      // 火山方舟要一对 AK/SK（面板输入格式 AK:SK），不是单个 API key。
      { id: ARK_PLATFORM_ID, label: `${ARK_LABEL} (AK/SK)`, verification: 'verified' as const },
    ]
  }

  /** Store one platform key into the credentials domain. */
  async saveKey(platform: string, key: string): Promise<void> {
    if (platform === ARK_PLATFORM_ID) {
      const pair = parseArkKeyPair(key)
      if (!pair) throw new Error('火山方舟要一对 AK/SK：按「AK:SK」填写（或分两行粘贴）')
      const invalid = arkKeyPairError(pair)
      if (invalid) throw new Error(invalid)
      const credentials = this.getCredentials()
      if (!credentials) throw new Error('凭证服务不可用')
      await credentials.set(credentialRef(ARK_AK_REFS[0]), pair.ak)
      await credentials.set(credentialRef(ARK_SK_REFS[0]), pair.sk)
      return
    }
    const ref = this.writeRefFor(platform)
    if (!ref) throw new Error(`未知平台：${platform}`)
    const trimmed = key.trim()
    if (!trimmed) throw new Error('key 不能为空')
    const credentials = this.getCredentials()
    if (!credentials) throw new Error('凭证服务不可用')
    await credentials.set(credentialRef(ref), trimmed)
  }

  /** Remove one platform key from the credentials domain. */
  async removeKey(platform: string): Promise<void> {
    if (platform === ARK_PLATFORM_ID) {
      const credentials = this.getCredentials()
      if (!credentials) return
      await credentials.unset(credentialRef(ARK_AK_REFS[0]))
      await credentials.unset(credentialRef(ARK_SK_REFS[0]))
      return
    }
    const ref = this.writeRefFor(platform)
    if (!ref) throw new Error(`未知平台：${platform}`)
    const credentials = this.getCredentials()
    if (!credentials) return
    await credentials.unset(credentialRef(ref))
  }

  /** Validate and persist one user-declared HTTP platform. */
  async addHttpPlatform(platform: CustomHttpPlatform): Promise<void> {
    const id = (platform.id ?? '').trim()
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error('id 只能含小写字母、数字、连字符')
    const label = (platform.label ?? '').trim()
    if (!label) throw new Error('名称不能为空')
    const endpoint = assertPublicHttpsUrl(platform.endpoint ?? '')
    const keyRef = (platform.keyRef ?? '').trim()
    if (!/^[A-Z][A-Z0-9_]*$/.test(keyRef)) throw new Error('凭证引用必须是大写下划线命名（如 MY_PLATFORM_API_KEY）')
    const format = (platform.format ?? '').trim()
    if (format !== 'openai-billing' && format !== 'newapi-account' && !FORMATS[format]) throw new Error(`未知格式：${format}`)
    if (!(CUSTOM_FORMATS as readonly string[]).includes(format)) throw new Error(`格式 ${format} 不适用于自定义平台`)
    const userId = (platform.userId ?? '').trim()
    const quotaPerUnit = platform.quotaPerUnit ?? 500000
    if (format === 'newapi-account' && !/^[1-9]\d*$/.test(userId)) throw new Error('NewAPI 用户 ID 必须是正整数')
    if (format === 'newapi-account' && (!Number.isFinite(quotaPerUnit) || quotaPerUnit <= 0)) throw new Error('NewAPI 每美元额度点必须是正数')
    const builtinIds = new Set([...DIRECT_ADAPTERS, ...CATALOG_EXTRA].map((a) => a.id))
    if (builtinIds.has(id)) throw new Error(`id ${id} 与内置平台重复`)
    const current = this.state().httpPlatforms
    if (current.some((p) => p.id === id)) throw new Error(`id ${id} 已存在`)
    // Only persist the NewAPI account fields for the format that consumes
    // them — other custom platforms should not carry dead userId/quotaPerUnit
    // entries in the settings file.
    const record: CustomHttpPlatform = format === 'newapi-account'
      ? { id, label, endpoint, keyRef, format, userId, quotaPerUnit }
      : { id, label, endpoint, keyRef, format }
    await this.patch({ httpPlatforms: [...current, record] })
    await this.refresh()
  }

  /** Remove one user-declared HTTP platform by id. */
  async removeHttpPlatform(id: string): Promise<void> {
    await this.patch({ httpPlatforms: this.state().httpPlatforms.filter((p) => p.id !== id) })
    await this.refresh()
  }

  /**
   * Persist the panel's manual card order. 排序发生在客户端（换模型立刻重排，
   * 不用等 Host 快照），这里只做「存」：清洗掉空白/超长/重复项后落盘。
   * 不触发刷新——顺序跟额度数据无关。
   */
  async setProviderOrder(order: string[]): Promise<void> {
    const clean: string[] = []
    for (const raw of order) {
      const key = raw.trim()
      if (key === '' || key.length > 120 || clean.includes(key)) continue
      clean.push(key)
      if (clean.length >= MAX_PROVIDER_ORDER) break
    }
    await this.patch({ providerOrder: clean })
  }

  /** Built-in login URLs overridden by config loginFlows. */
  private flows(): Map<string, LoginFlow> {
    const map = new Map<string, LoginFlow>()
    for (const [id, url] of Object.entries(DEFAULT_LOGIN_URLS)) map.set(id, { id, url })
    for (const f of this.state().loginFlows ?? []) {
      if (f.id && f.url) map.set(f.id, f)
    }
    return map
  }

  /** Platform id → login page URL, for the panel's 去登录 button. */
  loginUrls(): Record<string, string> {
    return Object.fromEntries([...this.flows().values()].map((f) => [f.id, f.url]))
  }

  /** Open the platform's login page. */
  async loginStart(platform: string): Promise<void> {
    const flow = this.flows().get(platform)
    if (!flow) throw new Error(`平台 ${platform} 没有配置登录页`)
    openUrl(flow.url, flow.debugChrome === true)
  }

  /** User confirms login: run the optional afterLogin hook, then refresh. */
  async loginDone(platform: string): Promise<Config> {
    const flow = this.flows().get(platform)
    if (flow?.afterLogin) {
      try {
        await execFileAsync('sh', ['-c', flow.afterLogin], { timeout: 60000 })
      } catch (error) {
        this.ctx.logger.warn(`quota: afterLogin for ${platform} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return this.refresh()
  }

  /**
   * One-shot connectivity probe for one platform card: re-run that card's own
   * fetch (or MCP tool chain) and report wall-clock latency plus the upstream
   * error when it fails. Read-only — the snapshot is not modified.
   */
  async probe(platform: string): Promise<{ ok: boolean; ms: number; message?: string }> {
    const started = Date.now()
    if (platform === ARK_PLATFORM_ID) {
      const pair = await resolveArkKeyPair(this.getCredentials())
      if (!pair) return { ok: false, ms: 0, message: '未配置 AK/SK（ARK_API_KEY 只能探活）' }
      try {
        await fetchArkUsage(pair, { signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) })
        return { ok: true, ms: Date.now() - started }
      } catch (error) {
        return { ok: false, ms: Date.now() - started, message: error instanceof Error ? error.message : String(error) }
      }
    }
    // Liveness-only cards (`probe#<provider>`, a model provider with no quota
    // row): re-run the same `/models` request the refresh made. Check before
    // `direct` adapters so a custom HTTP platform with `id: 'probe'` cannot
    // shadow `probe#*` cards.
    if (platform.startsWith('probe#')) {
      const lp = this.getProviders().find((p) => `probe#${p.id}` === platform)
      if (!lp?.keyRef || !lp.baseURL) return { ok: false, ms: 0, message: '未找到该模型供应商的 baseURL 或凭证引用' }
      const key = await resolveKey(this.getCredentials(), [lp.keyRef], [lp.keyRef])
      if (!key) return { ok: false, ms: 0, message: '未找到 API key（DSH 凭证与环境变量均无）' }
      const liveness = livenessRequest(lp.baseURL, key.value, lp.api)
      try {
        const resp = await fetch(liveness.url, { headers: liveness.headers, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) })
        return resp.ok ? { ok: true, ms: Date.now() - started } : { ok: false, ms: Date.now() - started, message: `探测失败 HTTP ${resp.status}` }
      } catch (error) {
        return { ok: false, ms: Date.now() - started, message: error instanceof Error ? error.message : String(error) }
      }
    }
    // 多账号卡片 id 形如 `deepseek#DEEPSEEK_B_API_KEY`：按该行自己的引用探活，
    // 不能落回适配器的默认引用（那会测到另一张卡）。
    const [platformId, explicitRef] = platform.split('#')
    // 账号钱包卡没有 API key：用登录态探活，别让用户以为「没配 key」。
    if (platformId === 'deepseek' && explicitRef === DEEPSEEK_ACCOUNT_REF) {
      const token = await readDeepSeekAccountToken(this.getCredentials())
      if (token === undefined) return { ok: false, ms: 0, message: '未登录 DeepSeek 账号，请先在 DSH 账号页登录' }
      try {
        await fetchDeepSeekAccountItems(token, AbortSignal.timeout(PROVIDER_TIMEOUT_MS))
        return { ok: true, ms: Date.now() - started }
      } catch (error) {
        return { ok: false, ms: Date.now() - started, message: error instanceof Error ? error.message : String(error) }
      }
    }
    const direct = this.allDirectAdapters().find((a) => a.id === platformId)
    if (direct) {
      const refs = explicitRef ? [explicitRef] : [...direct.keyRefs, ...direct.envKeys]
      const key = await resolveKey(this.getCredentials(), refs, refs)
      if (!key) return { ok: false, ms: 0, message: '未找到 API key（DSH 凭证与环境变量均无）' }
      try {
        const endpointOverride = this.state().endpointOverrides?.[direct.id]
        await direct.fetch(key.value, AbortSignal.timeout(PROVIDER_TIMEOUT_MS), { endpointOverride })
        return { ok: true, ms: Date.now() - started }
      } catch (error) {
        return { ok: false, ms: Date.now() - started, message: error instanceof Error ? error.message : String(error) }
      }
    }
    const mcp = this.mcpAdapters().find((a) => a.id === platform)
    const tools = this.ctx.get('tools')
    if (mcp && tools) {
      try {
        await runMcpAdapter(tools as ToolRuntime, mcp)
        return { ok: true, ms: Date.now() - started }
      } catch (error) {
        return { ok: false, ms: Date.now() - started, message: error instanceof Error ? error.message : String(error) }
      }
    }
    throw new Error(`未知平台：${platform}`)
  }

  /** Describe configured keys (never the values): which ref supplies each platform. */
  async keyStatus(): Promise<Record<string, { configured: boolean; source?: string; ref?: string; manual?: boolean }>> {
    const credentials = this.getCredentials()
    const out: Record<string, { configured: boolean; source?: string; ref?: string; manual?: boolean }> = {}
    for (const adapter of this.allDirectAdapters()) {
      const key = await resolveKey(credentials, adapter.keyRefs, adapter.envKeys)
      const privateRef = KEY_REFS[adapter.id as keyof typeof KEY_REFS]
      out[adapter.id] = key
        ? { configured: true, source: key.source, ref: key.ref, manual: key.ref === privateRef && key.source !== 'env' }
        : { configured: false }
    }
    // 火山方舟：按 AK + SK 成对判断，ref 显示成「AK 引用 + SK 引用」。
    const ark = await resolveArkKeyPair(credentials)
    out[ARK_PLATFORM_ID] = ark
      ? { configured: true, source: ark.source, ref: `${ark.akRef} + ${ark.skRef}`, manual: ark.source !== 'env' }
      : { configured: false }
    return out
  }
}
