import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'

import { TraeCNAuthPlugin } from '../index.mjs'

let dir, logFile, dataDir
const origFetch = globalThis.fetch
const origSetTimeout = globalThis.setTimeout

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'trae-captcha-test-'))
  logFile = join(dir, 'chrome-launch.jsonl')
  dataDir = join(dir, 'trae-data')
  process.env.MAGPIE_TEST_CHROME_LAUNCH_LOG = logFile
  process.env.MAGPIE_TRAE_DATA_DIR = dataDir
  process.env.MAGPIE_TRAE_NO_HUMAN_DELAY = '1'
  process.env.MAGPIE_NO_CHECKIN_PACING = '1'
})

afterEach(() => {
  globalThis.fetch = origFetch
  delete process.env.MAGPIE_TEST_CHROME_LAUNCH_LOG
  delete process.env.MAGPIE_TRAE_DATA_DIR
  delete process.env.MAGPIE_TRAE_NO_HUMAN_DELAY
  delete process.env.MAGPIE_NO_CHECKIN_PACING
})

const authObj = (uid) => ({
  type: 'oauth',
  access: 'test-access-token-' + uid,
  refresh: 'test-refresh-token-' + uid,
  expires: Date.now() + 3600_000,
  uid,
  accountId: 'user-' + uid,
  deviceId: '123456789012345',
  machineId: 'abcdef1234567890',
})

const makePlugin = () => TraeCNAuthPlugin({
  client: {
    auth: { set: async () => ({ data: true }), lock: async (_o, fn) => fn(undefined) },
    app: { log: async () => ({ data: true }) },
  },
})

const mockFetchCaptcha = (mode = 'captcha') => {
  const calls = []
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url || input)
    calls.push({ url, method: init?.method || 'GET' })
    if (url.includes('/trae/api/v2/ug/checkin_credits/status')) {
      if (mode === 'captcha') {
        return new Response(JSON.stringify({ code: 41001, message: '需要滑块验证 captcha verify_param' }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ code: 0, data: { checked_in: true, credits: 50, enable: true }, checked_in: true, credits: 50, enable: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/trae/api/v2/ug/checkin_credits/claim')) {
      return new Response(JSON.stringify({ code: 41001, message: '需要滑块验证 captcha' }), { status: 400, headers: { 'content-type': 'application/json' } })
    }
    // usage or user endpoints: return 401 to end quickly (never touches real network)
    return new Response('{}', { status: 400, headers: { 'content-type': 'application/json' } })
  }
  return calls
}

const launchLog = () => {
  try { return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
}

test('手动点「立即签到」遇验证码：返回 captcha 同时弹出独立 Chrome 窗口（不碰 Edge，不动 signIn）', async () => {
  const plugin = await makePlugin()
  mockFetchCaptcha('captcha')
  const r = await plugin.auth.action(async () => authObj('u1'), { id: 'trae-cn' }, { id: 'checkin' })
  assert.equal(r.outcome, 'captcha')
  assert.equal(r.signIn, 'kept')
  assert.ok(r.message.includes('Chrome'), 'message should mention Chrome popup')
  const logs = launchLog()
  assert.equal(logs.filter((x) => x.event === 'launch').length, 1)
  assert.equal(logs[0].namespace, 'trae-cn')
  assert.ok(logs[0].profileDir && logs[0].profileDir.includes('trae'), 'profile dir must be per-account persistent dir')
})

test('后台 auth.checkin 遇验证码：绝不弹窗（只回报结果）', async () => {
  const plugin = await makePlugin()
  mockFetchCaptcha('captcha')
  const r = await plugin.auth.checkin(async () => authObj('u2'), { id: 'trae-cn' })
  assert.equal(r.outcome, 'captcha')
  assert.equal(launchLog().length, 0, 'background checkin must never open Chrome')
})

test('「打开该账号浏览器」按钮 + usage 声明该 action：两个不同账号用不同 profile 目录', async () => {
  const plugin = await makePlugin()
  mockFetchCaptcha('status')
  const u = await plugin.auth.usage(async () => authObj('u3'))
  const ids = (u.actions || []).map((a) => a.id)
  assert.ok(ids.includes('checkin') && ids.includes('open_browser'), 'actions must include checkin and open_browser, got ' + ids.join(','))
  const r1 = await plugin.auth.action(async () => authObj('u3'), { id: 'trae-cn' }, { id: 'open_browser' })
  assert.ok(r1.message && r1.message.length > 0)
  // mock launch returns port:0, so openBrowser finishes quickly; launch log records two launches for two accounts
  await plugin.auth.action(async () => authObj('u4'), { id: 'trae-cn' }, { id: 'open_browser' })
  const launches = launchLog().filter((x) => x.event === 'launch')
  assert.equal(launches.length, 2)
  assert.notEqual(launches[0].profileDir, launches[1].profileDir, 'different accounts must not share Chrome profile')
})
