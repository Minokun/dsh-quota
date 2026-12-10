/**
 * Structured quota diagnostics and secret redaction (pure functions, zero I/O).
 *
 * Shared by the Host (`/plugins/dsh-quota/api/diag`) and the Browser panel so
 * failed cards and one-shot connectivity probes produce a clear PASS / FAIL
 * verdict with actionable next steps, and copied diagnostic reports never leak
 * API keys, cookies, JWTs, or local usernames.
 * @module dsh-quota/diagnostics
 */

import { DEEPSEEK_ACCOUNT_REF } from './platform-map.ts'

export type DiagnosticCategory =
  | 'ok'
  | 'auth_expired'
  | 'browser_data_denied'
  | 'insufficient_scope'
  | 'endpoint_unreachable'
  | 'mcp_not_configured'
  | 'missing_key'
  | 'rate_limited'
  | 'unknown_error'

export type DiagnosticSeverity = 'pass' | 'warn' | 'fail'

/**
 * bigmodel-mcp puts this marker at the head of its error when macOS refuses
 * to let the host read the browser's cookie store (`EPERM` on the profile
 * directory: the "App Data" privacy policy). Matched verbatim, never by prose.
 */
const BROWSER_DATA_DENIED = 'BROWSER_DATA_DENIED'

/** Errors that mean "the login state is gone — signing in again fixes it". */
const LOGIN_STATE = /未登录|未授权|未认证|401|登录|login|unauthorized/i

/**
 * Is this error the "browser data is off-limits" one (see
 * {@link BROWSER_DATA_DENIED})? Such a failure mentions 登录 too, so every
 * "is this a login problem?" check must ask this first.
 * @param message - A provider row's error message.
 * @returns True only for the marked error.
 */
export function isBrowserDataDenied(message: string | undefined): boolean {
  return typeof message === 'string' && message.includes(BROWSER_DATA_DENIED)
}

/**
 * Does this failure mean the user has to sign in again? False for
 * {@link isBrowserDataDenied}: there the browser is already logged in and
 * the OS blocks the cookie store, so a 去登录 button would be a dead end.
 * @param message - A provider row's error message.
 * @returns True for expired/missing-login errors that a re-login can fix.
 */
export function isLoginStateFailure(message: string | undefined): boolean {
  return typeof message === 'string' && LOGIN_STATE.test(message) && !isBrowserDataDenied(message)
}

export interface DiagnosticInput {
  id: string
  label: string
  status: string
  message?: string
  via?: string
  keyRef?: string
  probeMs?: number
  probeOk?: boolean
  probeMessage?: string
}

export interface DiagnosticEntry {
  id: string
  label: string
  keyRef?: string
  code: DiagnosticCategory
  severity: DiagnosticSeverity
  sanitizedMessage?: string
  probeMs?: number
  actionZh: string
  actionEn: string
}

export interface DiagnosticReport {
  /** First-line verdict: strictly begins with `PASS X / FAIL Y`. */
  verdictLine: string
  passCount: number
  warnCount: number
  failCount: number
  entries: DiagnosticEntry[]
  /** Copy-pasteable Markdown block with secrets and local paths scrubbed. */
  markdown: string
}

/**
 * Scrub API keys, Bearer tokens, JWTs, cookies, embedded URL credentials, and
 * home directory usernames from upstream error messages before rendering or
 * copying diagnostics.
 */
export function redactSecrets(raw: string): string {
  if (!raw) return ''
  let s = raw
  // Embedded URL credentials: https://user:pass@host -> https://***@host
  s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@')
  // Authorization: Bearer <token>
  s = s.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 ***')
  // JWT tokens (eyJ... . eyJ... . sig)
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, 'jwt-***')
  // Known key prefixes: sk-*, vela_ctrl_*, AKLT*, rk-*, gsk_*, xai-*
  s = s.replace(/\b(sk-(?:ant-admin01-|admin-|proj-|ant-)?)[A-Za-z0-9_-]{4,}\b/g, 'sk-***')
  s = s.replace(/\b(vela_ctrl_)[A-Za-z0-9_-]{4,}\b/g, '$1***')
  s = s.replace(/\b(AKLT)[A-Za-z0-9_-]{4,}\b/g, '$1***')
  s = s.replace(/\b(gsk_|xai-|rk-)[A-Za-z0-9_-]{6,}\b/g, '$1***')
  // Key/value headers or query params carrying tokens/cookies/secrets
  s = s.replace(/\b(x-api-key|api[_-]?key|access[_-]?token|secret|cookie|set-cookie|x-dsh-auth-token)\s*([:=])\s*([^\s,;'"&]+)/gi, '$1$2***')
  // Home directory paths (/Users/alice/... or /home/alice/... or C:\Users\alice\...)
  s = s.replace(/\/Users\/[^/\s]+\//g, '~/')
  s = s.replace(/\/home\/[^/\s]+\//g, '~/')
  s = s.replace(/[A-Za-z]:\\Users\\[^\\\s]+\\/g, '~\\')
  return s
}

/** Classify one platform's snapshot + optional probe result into a deterministic category. */
export function classifyQuotaIssue(input: DiagnosticInput): DiagnosticEntry {
  const effectiveFailed = input.probeOk === false || input.status !== 'ok'
  const rawMsg = (input.probeOk === false && input.probeMessage ? input.probeMessage : input.message) ?? ''
  const sanitized = redactSecrets(rawMsg).trim()
  const baseId = input.id.split('#')[0] ?? input.id

  if (!effectiveFailed) {
    return {
      id: input.id,
      label: input.label,
      ...(input.keyRef ? { keyRef: input.keyRef } : {}),
      ...(input.probeMs !== undefined ? { probeMs: input.probeMs } : {}),
      code: 'ok',
      severity: 'pass',
      ...(sanitized ? { sanitizedMessage: sanitized } : {}),
      actionZh: '正常',
      actionEn: 'Healthy',
    }
  }

  if (input.status === 'missing-mcp' && input.probeOk !== false) {
    return {
      id: input.id,
      label: input.label,
      code: 'mcp_not_configured',
      severity: 'warn',
      ...(sanitized ? { sanitizedMessage: sanitized } : {}),
      actionZh: '需在当前 DSH profile 的 cordis.patch.yml 中注册并启用对应 MCP 服务',
      actionEn: 'Register and enable the corresponding MCP server in your DSH profile cordis.patch.yml',
    }
  }

  if (input.status === 'missing-key' && input.probeOk !== false) {
    const isOd = baseId === 'opendesign'
    return {
      id: input.id,
      label: input.label,
      ...(input.keyRef ? { keyRef: input.keyRef } : {}),
      code: 'missing_key',
      severity: 'warn',
      ...(sanitized ? { sanitizedMessage: sanitized } : {}),
      actionZh: isOd
        ? '请先在 vela CLI 或 Open Design 桌面端完成登录，插件会自动同步登录态'
        : '请在 DSH 模型设置或下方「API Key 管理」中配置对应 API Key',
      actionEn: isOd
        ? 'Sign in via vela CLI or Open Design desktop first; dsh-quota syncs the session automatically'
        : 'Configure the API key in DSH model settings or under "API Keys" below',
    }
  }

  // Browser cookie store off-limits (macOS "App Data" policy without Full Disk
  // Access). Checked before every auth/scope rule: the message quotes the
  // upstream 登录状态已过期, which would otherwise be taken for "go log in
  // again" — the one thing that cannot help here.
  if (isBrowserDataDenied(rawMsg)) {
    return {
      id: input.id,
      label: input.label,
      ...(input.keyRef ? { keyRef: input.keyRef } : {}),
      code: 'browser_data_denied',
      severity: 'fail',
      ...(sanitized ? { sanitizedMessage: sanitized } : {}),
      actionZh: '读不到浏览器里的登录态：macOS 拒绝了本程序访问浏览器数据目录（不是没登录，反复重新登录无效）。请到「系统设置 → 隐私与安全性 → 完全磁盘访问」勾选启动它的应用（DeepSeek Harness）并重启；智谱额度与订阅有效期不受影响，仍由 API Key 直连行提供',
      actionEn: 'Cannot read the browser login: macOS denies this process access to the browser data directory (not a login problem — signing in again will not help). Enable the launching app (DeepSeek Harness) under System Settings → Privacy & Security → Full Disk Access and restart it; Zhipu quota and subscription dates keep working through the API-key row',
    }
  }

  // Rate limited (HTTP 429)
  if (/\bHTTP\s*429\b|rate[\s_-]*limit|too many requests|限流|请求过快/i.test(rawMsg)) {
    return {
      id: input.id,
      label: input.label,
      ...(input.keyRef ? { keyRef: input.keyRef } : {}),
      code: 'rate_limited',
      severity: 'warn',
      ...(sanitized ? { sanitizedMessage: sanitized } : {}),
      actionZh: '触发上游查询限频（HTTP 429），插件将按指数退避自动补刷，无需手动连点',
      actionEn: 'Upstream rate limit (HTTP 429); dsh-quota backs off and retries automatically',
    }
  }

  // Insufficient scope / Admin key mismatch (HTTP 403 or explicit scope/admin message)
  if (/\bHTTP\s*403\b|forbidden|insufficient|admin[\s_-]*key|organization[\s_-]*admin|权限不足|无权限/i.test(rawMsg)) {
    const needsAdmin = baseId === 'openai' || baseId === 'anthropic' || /openai|anthropic/i.test(baseId)
    return {
      id: input.id,
      label: input.label,
      ...(input.keyRef ? { keyRef: input.keyRef } : {}),
      code: 'insufficient_scope',
      severity: 'fail',
      ...(sanitized ? { sanitizedMessage: sanitized } : {}),
      actionZh: needsAdmin
        ? '权限不足（HTTP 403）：官方账单接口需要组织级 Admin Key（如 sk-admin-* / sk-ant-admin-*），普通推理 sk-* 无法读取账单'
        : '权限不足（HTTP 403）：当前凭证缺少账单/用量读取权限（如火山 IAM 权限或控制台令牌范围）',
      actionEn: needsAdmin
        ? 'Insufficient scope (HTTP 403): billing endpoints require an Organization Admin Key (sk-admin-* / sk-ant-admin-*), not a standard model key'
        : 'Insufficient scope (HTTP 403): this credential lacks billing/quota read permissions',
    }
  }

  // Auth expired / invalid key (HTTP 401, or a vendor business code that means
  // "we got your key and rejected it"). 智谱 returns HTTP 200 + code 1000 for
  // every failure, so the HTTP-status regexes above can never catch it; its
  // adapter now surfaces `身份验证失败（upstream code 1000）`, matched here.
  if (/\bHTTP\s*401\b|unauthorized|invalid[\s_-]*api[\s_-]*key|authentication|未登录|未授权|未认证|登录已?过期|token.*expired|身份验证失败|认证失败|鉴权失败|upstream code 100[01]\b/i.test(rawMsg)) {
    const viaMcp = input.via === 'mcp'
    // 智谱 Coding Plan：额度打满后上游会连 key 一起收回（配额接口与 chat
    // 推理接口同时回 1000），此时「点测复核」只会拿同一把死 key 重放同一个
    // 请求，永远修不好 —— 必须换 key。
    const zai = baseId === 'zhipu' || baseId === 'zai'
    return {
      id: input.id,
      label: input.label,
      ...(input.keyRef ? { keyRef: input.keyRef } : {}),
      code: 'auth_expired',
      severity: 'fail',
      ...(sanitized ? { sanitizedMessage: sanitized } : {}),
      actionZh: viaMcp
        ? '登录态已过期：点击卡片上的「去登录」完成续期后再点重试'
        : zai
          ? '鉴权失败：这把智谱 API Key 已失效（常见于 Coding Plan 额度打满后被上游收回，或控制台里已删除/重置）。点「测」只会用同一把失效 key 重放，修不好。请到 open.bigmodel.cn 确认套餐窗口已重置后新建 API Key，替换 DSH 凭证里的 ZAI_CODING_CN_API_KEY'
          : '鉴权失败（HTTP 401）：API Key 已失效或填错（NewAPI 账户模式需填系统访问令牌而非 sk-*）',
      actionEn: viaMcp
        ? 'Session expired: click "Sign in" on the card to renew cookies, then retry'
        : zai
          ? 'Authentication failed: this Zhipu API key is no longer valid (typically revoked upstream once a Coding Plan window is exhausted, or deleted/rotated in the console). Clicking "Test" only replays the same dead key. Check the plan window at open.bigmodel.cn, then create a new API key and replace ZAI_CODING_CN_API_KEY'
          : 'Authentication failed (HTTP 401): API key is invalid or expired (newapi-account requires a system access token, not sk-*)',
    }
  }

  // Endpoint unreachable / HTML response / 404 / DNS / timeout
  if (/\bHTTP\s*(404|502|503|504)\b|不是合法\s*JSON|<!doctype|<html|enotfound|econnrefused|econnreset|etimedout|fetch failed|timed?\s*out|aborterror|network/i.test(rawMsg)) {
    // 登录态账号钱包卡查的是 platform.deepseek.com 的固定接口（与 DSH 账号页
    // 同一个），没有 endpointOverrides 入口，也没有可迁移的备用域名；把这
    // 类失败写成「换个域名」只会把用户引到死路，掩盖真正的原因（平台 5xx）。
    const accountWallet = input.keyRef === DEEPSEEK_ACCOUNT_REF
    return {
      id: input.id,
      label: input.label,
      ...(input.keyRef ? { keyRef: input.keyRef } : {}),
      code: 'endpoint_unreachable',
      severity: 'fail',
      ...(sanitized ? { sanitizedMessage: sanitized } : {}),
      actionZh: accountWallet
        ? 'DeepSeek 平台账号接口服务端 5xx/超时（与 DSH 账号页同一接口，非本地凭证或配置问题）；插件会自动退避重试，稍后也可手点重试'
        : '端点不可达或返回了非 JSON 页面：请检查网络连通性，或通过 endpointOverrides 覆盖迁移后的接口域名',
      actionEn: accountWallet
        ? 'DeepSeek platform account API (the same endpoint as the DSH account page) returned 5xx/timeout; not a local credential or config issue. dsh-quota backs off and retries automatically'
        : 'Endpoint unreachable or returned non-JSON HTML: check network access or set endpointOverrides if the vendor migrated hosts',
    }
  }

  return {
    id: input.id,
    label: input.label,
    ...(input.keyRef ? { keyRef: input.keyRef } : {}),
    code: 'unknown_error',
    severity: 'fail',
    ...(sanitized ? { sanitizedMessage: sanitized } : {}),
    actionZh: '上游返回未识别异常：可点卡片右上「测」复核，或复制脱敏自检报告提交反馈',
    actionEn: 'Unrecognized upstream error: click "Test" on the card or copy the redacted report to file an issue',
  }
}

/** Build a full diagnostic summary + copyable redacted Markdown report. */
export function buildDiagnosticReport(
  providers: readonly DiagnosticInput[],
  opts: { lang?: 'zh' | 'en'; exposeAgentTool?: boolean; skippedRoutes?: ReadonlyArray<{ id: string; reasonZh: string; reasonEn: string }> } = {},
): DiagnosticReport {
  const lang = opts.lang ?? 'zh'
  const entries = providers.map(classifyQuotaIssue)
  const passCount = entries.filter((e) => e.severity === 'pass').length
  const warnCount = entries.filter((e) => e.severity === 'warn').length
  const failCount = entries.filter((e) => e.severity === 'fail').length

  const verdictLine = warnCount > 0
    ? `PASS ${String(passCount)} / FAIL ${String(failCount)} / WARN ${String(warnCount)}`
    : `PASS ${String(passCount)} / FAIL ${String(failCount)}`

  const lines: string[] = [
    verdictLine,
    `- agentTool(quota_refresh): ${opts.exposeAgentTool === true ? 'enabled' : 'disabled (default)'}`,
  ]
  for (const e of entries) {
    const tag = e.severity.toUpperCase()
    const refPart = e.keyRef ? ` [ref=${redactSecrets(e.keyRef)}]` : ''
    const msPart = e.probeMs !== undefined ? ` (${String(e.probeMs)}ms)` : ''
    const action = lang === 'en' ? e.actionEn : e.actionZh
    const detail = e.sanitizedMessage ? ` — ${e.sanitizedMessage.slice(0, 140)}` : ''
    lines.push(`- [${tag}] ${e.id} (${e.code})${refPart}${msPart}: ${action}${detail}`)
  }
  for (const s of opts.skippedRoutes ?? []) {
    lines.push(`- [INFO] route:${s.id}: ${lang === 'en' ? s.reasonEn : s.reasonZh}`)
  }

  return {
    verdictLine,
    passCount,
    warnCount,
    failCount,
    entries,
    markdown: lines.join('\n'),
  }
}
