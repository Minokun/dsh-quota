/**
 * 智谱 BigModel 的订阅信息：两个来源、一份解析、一条并存规则。
 *
 * 订阅有效期（GLM Coding Pro 之类）有两条取数路径，端点相同
 * （`GET /api/biz/subscription/list`），差别只在凭证：
 *
 *   - **直连行** `智谱 Coding Plan`：标准 API key。`accountSet` /
 *     `getCustomerInfo` 对 API key 是 403（控制台 JWT 专用），但订阅列表
 *     开放（2026-12 实测，`ZAI_CODING_CN_API_KEY`），所以订阅有效期和
 *     账户余额（`query-customer-account-report`）都不需要浏览器登录。
 *   - **MCP 行** `智谱 BigModel`：`bigmodel-mcp` 的登录态（浏览器 cookie 里
 *     解出的控制台 JWT）。这条路能自动续期的前提是本进程读得到浏览器
 *     数据目录；macOS 的「应用数据」隐私策略会让缺少「完全磁盘访问」的
 *     宿主（如 DSH）一律 EPERM——此时用户在浏览器里登录多少次都没用。
 *
 * 两条路解析出的是同一种条目，所以共用 {@link bigmodelSubscriptionItems}；
 * MCP 行失败、而直连行已经把同样的信息摆出来时，这张失败行由
 * {@link dropCoveredBigmodelMcpRow} 收起，面板不再挂着一张永远
 * 「要登录」的卡。
 * @module dsh-quota/bigmodel-subscription
 */

import type { ProviderSnapshot, QuotaItem } from './config.ts'

/** MCP 平台行 id（`McpAdapter.id === 'bigmodel'`）。 */
export const BIGMODEL_MCP_ID = 'bigmodel'

/** 订阅行的 display 前缀：生效中 / 已结束（见 {@link bigmodelSubscriptionItems}）。 */
const ENTITLEMENT_DISPLAY = /^(生效中|已结束)/

function str(v: unknown): string | undefined {
  return v === null || v === undefined ? undefined : String(v)
}

/**
 * Coding-plan entitlement for the BigModel account row: `valid` is the console's
 * `"<start> - <end>"` span string, so keep the latest end date per product.
 * @param rows - Subscription records (`{ productName, status, valid }`).
 * @returns One item per product name; nothing when the account holds no subscription.
 */
export function bigmodelSubscriptionItems(rows: readonly Record<string, unknown>[]): QuotaItem[] {
  const seen = new Map<string, { end?: string; status?: string }>()
  for (const row of rows) {
    const name = str(row.productName) ?? '订阅'
    const span = str(row.valid) ?? ''
    // `valid` looks like "2027-03-28 10:00:00-2028-03-28 10:00:00": the last
    // date in the span is the end of the paid period.
    const dates = span.match(/\d{4}-\d{2}-\d{2}/g) ?? []
    const end = dates.length >= 2 ? dates[dates.length - 1] : undefined
    const prev = seen.get(name)
    if (!prev || (end !== undefined && (prev.end === undefined || end > prev.end))) {
      seen.set(name, { end, status: str(row.status) })
    }
  }
  const items: QuotaItem[] = []
  for (const [name, { end, status }] of seen) {
    const active = status === undefined || /VALID|生效/i.test(status)
    items.push({
      label: name,
      display: active ? (end ? `生效中 · 至 ${end}` : '生效中') : `已结束${end ? ` · 原至 ${end}` : ''}`,
    })
  }
  return items
}

/**
 * Parse the HTTP envelope of `GET /api/biz/subscription/list` into entitlement
 * rows (the direct adapter's path; `{ code, msg, data: [...] }`).
 * @param body - The response body, or the bare `data` array.
 * @returns Entitlement items; an empty array when the envelope carries none.
 */
export function zhipuSubscriptionItems(body: unknown): QuotaItem[] {
  const raw = body as Record<string, unknown> | null | undefined
  if (raw === null || raw === undefined || typeof raw !== 'object') return []
  const rows = Array.isArray(raw.data)
    ? raw.data as Record<string, unknown>[]
    : (Array.isArray(raw) ? raw as Record<string, unknown>[] : [])
  return bigmodelSubscriptionItems(rows)
}

/** Is this item a subscription entitlement row (the shared display format)? */
export function isSubscriptionEntitlement(item: QuotaItem): boolean {
  return ENTITLEMENT_DISPLAY.test(item.display ?? '')
}

/** The direct Zhipu row when it already shows what the BigModel MCP row would. */
function coversBigmodelRow(row: ProviderSnapshot): boolean {
  if (row.status !== 'ok') return false
  if (row.id !== 'zhipu' && !row.id.startsWith('zhipu#')) return false
  // Both halves of the MCP row: the entitlement (its reason to exist) and the
  // account balance. Only a fully covered miss may be hidden.
  return row.items.some(isSubscriptionEntitlement) && row.items.some((item) => item.label === '账户余额')
}

/**
 * 收起已被直连行覆盖、且本轮失败的 BigModel MCP 行。
 *
 * MCP 行只在失败时让位：它正常时照常显示（与余额在 magpie 行上重复一样，
 * 属于既有行为）。失败时它一个数字都显示不出来，挂在面板上只剩一句
 * 「登录状态已过期」和「去登录」按钮——而那句话并不总成立：宿主没有
 * 「完全磁盘访问」时浏览器里的登录态根本读不到，用户反复登录也无效。
 * 直连行此时已给出同样的订阅有效期与余额，这张失败卡纯属误导。
 * @param providers - 本轮全部平台行。
 * @returns 去掉该失败行后的新数组（不修改入参）。
 */
export function dropCoveredBigmodelMcpRow<T extends ProviderSnapshot>(providers: readonly T[]): T[] {
  const mcp = providers.find((p) => p.id === BIGMODEL_MCP_ID)
  if (mcp === undefined || mcp.status !== 'error') return [...providers]
  if (!providers.some(coversBigmodelRow)) return [...providers]
  return providers.filter((p) => p !== mcp)
}
