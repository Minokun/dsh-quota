import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import {
  BIGMODEL_MCP_ID,
  bigmodelSubscriptionItems,
  dropCoveredBigmodelMcpRow,
  isSubscriptionEntitlement,
  zhipuSubscriptionItems,
} from '../src/bigmodel-subscription.ts'
import { Config } from '../src/config.ts'
import type { ProviderSnapshot, QuotaItem } from '../src/config.ts'
import { QuotaController, type LlmProviderInfo } from '../src/controller.ts'
import { classifyQuotaIssue, isBrowserDataDenied, isLoginStateFailure } from '../src/diagnostics.ts'
import { createStateStore } from '../src/state-store.ts'

const VALID = '2027-03-28 10:00:00-2028-03-28 10:00:00'

// ── subscription rows: one parser for the API-key row and the MCP row ────────

test('bigmodelSubscriptionItems keeps the latest end date per product', () => {
  const items = bigmodelSubscriptionItems([
    { productName: 'GLM Coding Pro', status: 'VALID', valid: VALID },
    // Same product, a later prepaid period: the plan runs until the last one ends.
    { productName: 'GLM Coding Pro', status: 'VALID', valid: '2027-03-28 10:00:00-2027-04-28 10:00:00' },
    { productName: 'GLM Coding Max', status: 'VALID', valid: '2026-01-01 10:00:00-2026-06-01 10:00:00' },
  ])
  assert.deepEqual(items, [
    { label: 'GLM Coding Pro', display: '生效中 · 至 2028-03-28' },
    { label: 'GLM Coding Max', display: '生效中 · 至 2026-06-01' },
  ])
})

test('bigmodelSubscriptionItems says 已结束 for an expired plan and nothing for no plan', () => {
  assert.deepEqual(
    bigmodelSubscriptionItems([{ productName: 'GLM Coding Pro', status: 'EXPIRED', valid: VALID }]),
    [{ label: 'GLM Coding Pro', display: '已结束 · 原至 2028-03-28' }],
  )
  assert.deepEqual(bigmodelSubscriptionItems([]), [])
})

test('zhipuSubscriptionItems unwraps the HTTP envelope and tolerates odd bodies', () => {
  const body = { code: 200, msg: '操作成功', success: true, data: [{ productName: 'GLM Coding Pro', status: 'VALID', valid: VALID }] }
  const expected = [{ label: 'GLM Coding Pro', display: '生效中 · 至 2028-03-28' }]
  assert.deepEqual(zhipuSubscriptionItems(body), expected)
  assert.deepEqual(zhipuSubscriptionItems(body.data), expected, 'a bare data array parses the same')
  assert.deepEqual(zhipuSubscriptionItems({ code: 1000, msg: '身份验证失败', data: null }), [])
  assert.deepEqual(zhipuSubscriptionItems(null), [])
  assert.deepEqual(zhipuSubscriptionItems('nope'), [])
})

test('isSubscriptionEntitlement recognises only the shared entitlement format', () => {
  assert.equal(isSubscriptionEntitlement({ label: 'GLM Coding Pro', display: '生效中 · 至 2028-03-28' }), true)
  assert.equal(isSubscriptionEntitlement({ label: 'x', display: '已结束 · 原至 2026-01-01' }), true)
  // A window / balance row never counts, whatever its label says.
  assert.equal(isSubscriptionEntitlement({ label: '5 小时窗口', percent: 10 }), false)
  assert.equal(isSubscriptionEntitlement({ label: '账户余额', display: '¥96.53' }), false)
})

// ── the failed MCP row yields to a direct row that already shows the same ─────

const entitlement: QuotaItem = { label: 'GLM Coding Pro', display: '生效中 · 至 2028-03-28' }
const balance: QuotaItem = { label: '账户余额', display: '¥96.53' }

function row(partial: Partial<ProviderSnapshot> & Pick<ProviderSnapshot, 'id'>): ProviderSnapshot {
  return { label: partial.id, status: 'ok', items: [], ...partial } as ProviderSnapshot
}

test('a failed BigModel MCP row is dropped when the API-key row shows the subscription and the balance', () => {
  // The reported bug: the MCP row sat on the panel as a red "登录状态已过期 /
  // 去登录" card while the direct row right above it already had both facts.
  const mcp = row({ id: BIGMODEL_MCP_ID, label: '智谱 BigModel', status: 'error', message: 'API error: 登录状态已过期', via: 'mcp' })
  const direct = row({ id: 'zhipu', label: '智谱 Coding Plan', items: [{ label: '5 小时窗口', percent: 1 }, entitlement, balance] })
  const kept = dropCoveredBigmodelMcpRow([direct, mcp])
  assert.deepEqual(kept, [direct])
})

test('the MCP row stays when the direct row does not carry a subscription', () => {
  // No Coding Plan under that key, or the subscription call failed: the MCP
  // row is still the only place the entitlement could come from.
  const mcp = row({ id: BIGMODEL_MCP_ID, status: 'error', message: 'API error: 登录状态已过期' })
  const direct = row({ id: 'zhipu', items: [{ label: '5 小时窗口', percent: 1 }, balance] })
  assert.deepEqual(dropCoveredBigmodelMcpRow([direct, mcp]), [direct, mcp])
})

test('the MCP row stays when the direct row has the subscription but failed or lacks the balance', () => {
  const mcp = row({ id: BIGMODEL_MCP_ID, status: 'error', message: 'x' })
  const failedDirect = row({ id: 'zhipu', status: 'error', message: 'HTTP 500', items: [] })
  assert.deepEqual(dropCoveredBigmodelMcpRow([failedDirect, mcp]), [failedDirect, mcp])
  const noBalance = row({ id: 'zhipu', items: [{ label: '5 小时窗口', percent: 1 }, entitlement] })
  assert.deepEqual(dropCoveredBigmodelMcpRow([noBalance, mcp]), [noBalance, mcp])
})

test('a healthy BigModel MCP row is never dropped (the panel keeps its existing rows)', () => {
  const mcp = row({ id: BIGMODEL_MCP_ID, via: 'mcp', items: [entitlement, balance] })
  const direct = row({ id: 'zhipu', items: [entitlement, balance] })
  assert.deepEqual(dropCoveredBigmodelMcpRow([direct, mcp]), [direct, mcp])
})

test('any Zhipu direct account covers the MCP row, other platforms do not', () => {
  const mcp = row({ id: BIGMODEL_MCP_ID, status: 'error', message: 'x' })
  const secondAccount = row({ id: 'zhipu#ZHIPU_API_KEY', items: [entitlement, balance] })
  assert.deepEqual(dropCoveredBigmodelMcpRow([secondAccount, mcp]), [secondAccount])
  const foreign = row({ id: 'magpie#zhipu', items: [entitlement, balance] })
  assert.deepEqual(dropCoveredBigmodelMcpRow([foreign, mcp]), [foreign, mcp])
})

test('dropCoveredBigmodelMcpRow returns a copy and leaves the input untouched', () => {
  const mcp = row({ id: BIGMODEL_MCP_ID, status: 'error', message: 'x' })
  const direct = row({ id: 'zhipu', items: [entitlement, balance] })
  const input = [direct, mcp]
  const out = dropCoveredBigmodelMcpRow(input)
  assert.notEqual(out, input)
  assert.equal(input.length, 2)
  assert.deepEqual(dropCoveredBigmodelMcpRow([direct]), [direct])
})

// ── diagnostics: a blocked cookie store is not a login problem ───────────────

const DENIED = 'BROWSER_DATA_DENIED: 智谱登录态不可用（API error: 登录状态已过期），且无法自动续期——macOS 拒绝了本程序读取浏览器数据（Google Chrome）里的 Cookie。请到「系统设置 → 隐私与安全性 → 完全磁盘访问」勾选启动本程序的应用'

test('the browser-data error is classified by its marker, before the quoted 登录状态已过期', () => {
  const entry = classifyQuotaIssue({ id: BIGMODEL_MCP_ID, label: '智谱 BigModel', status: 'error', message: DENIED, via: 'mcp' })
  assert.equal(entry.code, 'browser_data_denied')
  assert.equal(entry.severity, 'fail')
  assert.match(entry.actionZh, /完全磁盘访问/)
  assert.match(entry.actionZh, /不是没登录/)
  assert.doesNotMatch(entry.actionZh, /去登录/)
  assert.match(entry.actionEn, /Full Disk Access/)
})

test('isBrowserDataDenied / isLoginStateFailure separate the two causes', () => {
  assert.equal(isBrowserDataDenied(DENIED), true)
  assert.equal(isBrowserDataDenied('API error: 登录状态已过期'), false)
  assert.equal(isBrowserDataDenied(undefined), false)

  // 去登录 is the right advice only when a re-login can actually fix it.
  assert.equal(isLoginStateFailure('API error: 登录状态已过期'), true)
  assert.equal(isLoginStateFailure('HTTP 401 Unauthorized'), true)
  assert.equal(isLoginStateFailure('登录态'), true)
  assert.equal(isLoginStateFailure(DENIED), false, 'the message quotes 登录状态已过期 but re-login cannot help')
  assert.equal(isLoginStateFailure('HTTP 500'), false)
  assert.equal(isLoginStateFailure(undefined), false)
})

// ── end to end through the controller's refresh ──────────────────────────────

/** Batch-shaped tool runtime that answers every call with the same failure. */
function failingTools(message: string): unknown {
  return {
    selectExecutor: () => undefined,
    definitions: () => [],
    async execute() {
      return { results: [{ callId: 'c', result: { isError: true, error: { message }, content: [] } }], additionalContexts: [], concluded: false }
    },
  }
}

function fakeContext(tools: unknown): Context {
  return {
    effect: () => () => undefined,
    get: (key: string) => (key === 'tools' ? tools : undefined),
    logger: { warn: () => undefined, info: () => undefined, debug: () => undefined },
  } as unknown as Context
}

/** Credentials domain holding exactly one key: the Zhipu Coding Plan ref. */
const zhipuOnlyCredentials: CredentialProvider = {
  async resolve(ref: unknown) {
    return String(ref) === 'ZAI_CODING_CN_API_KEY' ? { value: 'zai-key', source: 'file' } : undefined
  },
} as unknown as CredentialProvider

const ZHIPU_PROVIDER: LlmProviderInfo = { id: 'zai-coding-cn', label: '智谱', keyRef: 'ZAI_CODING_CN_API_KEY' }

/** Run one refresh with the Zhipu key and a BigModel MCP server that fails. */
async function refreshWithZhipu(upstream: { quota: unknown; subscription: () => Promise<Response> }): Promise<ProviderSnapshot[]> {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input)
    if (url.includes('/api/monitor/usage/quota/limit')) return new Response(JSON.stringify(upstream.quota), { status: 200 })
    if (url.includes('/api/biz/subscription/list')) return upstream.subscription()
    if (url.includes('/api/biz/account/query-customer-account-report')) {
      return new Response(JSON.stringify({ code: 200, data: { availableBalance: 96.53, totalSpendAmount: 218.38 } }), { status: 200 })
    }
    return new Response('', { status: 404 })
  }) as typeof fetch
  try {
    const store = createStateStore({ config: Config({}), entryNs: 'quota', getSettingsForms: () => undefined, getLegacyScope: () => undefined })
    const controller = new QuotaController(
      fakeContext(failingTools('API error: 登录状态已过期')),
      store,
      () => zhipuOnlyCredentials,
      () => [],
      () => undefined,
      () => [ZHIPU_PROVIDER],
    )
    const state = await controller.refresh()
    return state.providers
  } finally {
    globalThis.fetch = originalFetch
  }
}

const QUOTA_OK = { code: 200, data: { planName: 'pro', limits: [{ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 1 }] } }
const SUBS_OK = [{ productName: 'GLM Coding Pro', status: 'VALID', valid: VALID }]

test('refresh: with the subscription on the API-key row, the failed BigModel MCP row leaves the panel', async () => {
  const rows = await refreshWithZhipu({
    quota: QUOTA_OK,
    subscription: async () => new Response(JSON.stringify({ code: 200, data: SUBS_OK }), { status: 200 }),
  })
  assert.equal(rows.some((r) => r.id === BIGMODEL_MCP_ID), false, 'no red 登录状态已过期 card any more')
  const direct = rows.find((r) => r.id === 'zhipu')
  assert.ok(direct)
  assert.equal(direct.status, 'ok')
  // Windows first, then the entitlement ahead of the balance (same order as the MCP row).
  assert.deepEqual(
    direct.items.map((item) => item.label),
    ['5 小时窗口', 'GLM Coding Pro', '账户余额', '累计消费'],
  )
  assert.equal(direct.items[1]?.display, '生效中 · 至 2028-03-28')
})

test('refresh: without a readable subscription the MCP row must stay (it may still be the only source)', async () => {
  const rows = await refreshWithZhipu({
    quota: QUOTA_OK,
    // The console refuses the key for this call: 403 must not invent an entitlement row.
    subscription: async () => new Response('APIKey not allow access', { status: 403 }),
  })
  const mcp = rows.find((r) => r.id === BIGMODEL_MCP_ID)
  assert.ok(mcp, 'the failing MCP row is still reported')
  assert.equal(mcp.status, 'error')
  assert.equal(mcp.message, 'API error: 登录状态已过期')
  const direct = rows.find((r) => r.id === 'zhipu')
  assert.deepEqual(direct?.items.map((item) => item.label), ['5 小时窗口', '账户余额', '累计消费'])
})
