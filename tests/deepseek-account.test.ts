import assert from 'node:assert/strict'
import test from 'node:test'
import { accountRetryFailure, compactAccountFailure } from '../src/deepseek-account.ts'
import { classifyQuotaIssue } from '../src/diagnostics.ts'

const OPENRESTY_502 = 'HTTP 502 <html> <head><title>502 Bad Gateway</title></head> <body> <center><h1>502 Bad Gateway</h1></center> <hr><center>openresty</center> </body> </html>'
const TIMEOUT = 'The operation was aborted due to timeout'

test('compactAccountFailure keeps the status, drops the openresty HTML page', () => {
  assert.equal(compactAccountFailure(OPENRESTY_502), 'HTTP 502（HTML 错误页）')
  // Non-HTTP failures (timeouts, business errors) stay verbatim.
  assert.equal(compactAccountFailure(TIMEOUT), TIMEOUT)
  // A JSON body after the status is not worth keeping in the card either.
  assert.equal(compactAccountFailure('HTTP 403 {"error":"forbidden"}'), 'HTTP 403')
})

test('accountRetryFailure keeps the first 5xx when the retry times out', () => {
  assert.equal(
    accountRetryFailure(OPENRESTY_502, TIMEOUT),
    'HTTP 502（HTML 错误页）；重试：The operation was aborted due to timeout',
  )
  // Same reason twice (e.g. two 502s): no duplicate suffix.
  assert.equal(accountRetryFailure(OPENRESTY_502, OPENRESTY_502), 'HTTP 502（HTML 错误页）')
  assert.equal(accountRetryFailure('boom', 'boom'), 'boom')
})

test('merged retry failure still classifies as the account-side platform 5xx', () => {
  const merged = accountRetryFailure(OPENRESTY_502, TIMEOUT)
  const diag = classifyQuotaIssue({
    id: 'deepseek#DEEPSEEK_ACCOUNT',
    label: 'DeepSeek · 账号',
    status: 'error',
    message: merged,
    keyRef: 'DEEPSEEK_ACCOUNT',
  })
  assert.equal(diag.code, 'endpoint_unreachable')
  assert.equal(diag.severity, 'fail')
  // Both causes survive into the report, and the hint stays account-specific.
  assert.match(diag.sanitizedMessage ?? '', /HTTP 502/)
  assert.match(diag.sanitizedMessage ?? '', /timed out|timeout/i)
  assert.equal(/endpointOverrides/.test(diag.actionZh), false)
})
