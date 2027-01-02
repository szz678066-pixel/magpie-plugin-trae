// 离线测试：cdpTraeCall 与 injectTraeLoginState（模块级，mock WebSocket）
import test from 'node:test'
import assert from 'node:assert/strict'

// 安装 mock WebSocket（在 import 插件前）
const instances = []
globalThis.WebSocket = class MockWebSocket {
  constructor(url) {
    this.url = url
    this.sent = []
    this.onopen = null
    this.onmessage = null
    this.onerror = null
    this.onclose = null
    this.behavior = instances._behavior || 'ok'
    instances.push(this)
    setTimeout(() => { if (this.onopen) this.onopen() }, 5)
  }
  send(data) {
    const msg = JSON.parse(data)
    this.sent.push(msg)
    if (this.behavior === 'timeout') return // 不回应
    if (this.behavior === 'error-cmd' && msg.method === 'Runtime.evaluate') {
      setTimeout(() => { if (this.onmessage) this.onmessage({ data: JSON.stringify({ id: msg.id, error: { message: 'eval failed' } }) }) }, 5)
      return
    }
    setTimeout(() => {
      // 先回一条串台响应（id 不匹配），应被忽略
      if (this.onmessage) this.onmessage({ data: JSON.stringify({ id: 999, result: { wrong: true } }) })
      if (this.onmessage) this.onmessage({ data: JSON.stringify({ id: msg.id, result: { ok: true, method: msg.method } }) })
    }, 5)
  }
  close() { if (this.onclose) this.onclose() }
}

const { cdpTraeCall, injectTraeLoginState } = await import('../index.mjs')

test('cdpTraeCall：按 id 顺序匹配响应、忽略串台、返回完整结果数组', async () => {
  instances.length = 0
  instances._behavior = 'ok'
  const r = await cdpTraeCall('ws://mock/1', [['Page.enable', {}], ['Page.navigate', { url: 'https://x' }]], { timeoutMs: 1000 })
  assert.equal(r.length, 2)
  assert.equal(r[0].method, 'Page.enable')
  assert.equal(r[1].method, 'Page.navigate')
  assert.equal(instances[0].sent.length, 2)
})

test('cdpTraeCall：CDP error 响应明确报错（不静默 resolve）', async () => {
  instances.length = 0
  instances._behavior = 'error-cmd'
  await assert.rejects(
    cdpTraeCall('ws://mock/2', [['Runtime.evaluate', { expression: 'x' }]], { timeoutMs: 1000 }),
    /被 CDP 拒绝/
  )
})

test('cdpTraeCall：超时明确报错', async () => {
  instances.length = 0
  instances._behavior = 'timeout'
  await assert.rejects(
    cdpTraeCall('ws://mock/3', [['Page.enable', {}]], { timeoutMs: 80 }),
    /超时/
  )
})

test('injectTraeLoginState：写 localStorage + 可选 cookie 注入并导航到 /ide', async () => {
  instances.length = 0
  instances._behavior = 'ok'
  const r = await injectTraeLoginState({
    wsUrl: 'ws://mock/4',
    token: 'tok-abc',
    cookies: [{ name: 'SESSION', value: 'v1', domain: '.trae.cn' }],
    settleMs: 10,
    timeoutMs: 1000,
    retries: 0,
  })
  assert.equal(r.injected, true)
  const allSent = instances.flatMap(w => w.sent)
  const evalCmd = allSent.find(m => m.method === 'Runtime.evaluate')
  assert.ok(evalCmd.params.expression.includes('Cloud-IDE-Token'))
  assert.ok(evalCmd.params.expression.includes('tok-abc'))
  const cookieCmd = allSent.find(m => m.method === 'Storage.setCookies')
  assert.ok(cookieCmd, 'should call Storage.setCookies')
  assert.equal(cookieCmd.params.cookies.length, 1)
})

test('injectTraeLoginState：无 token 直接抛错；不传 cookie 时不调 Storage.setCookies', async () => {
  await assert.rejects(injectTraeLoginState({ wsUrl: 'ws://mock/5', token: '' }), /缺少登录令牌/)
  instances.length = 0
  instances._behavior = 'ok'
  await injectTraeLoginState({ wsUrl: 'ws://mock/6', token: 't2', settleMs: 10, timeoutMs: 1000, retries: 0 })
  const allSent = instances.flatMap(w => w.sent)
  assert.ok(!allSent.some(m => m.method === 'Storage.setCookies'))
})

test('cdpTraeCall：预取消 signal 不建立连接并抛 AbortError', async () => {
  instances.length = 0
  instances._behavior = 'ok'
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    cdpTraeCall('ws://mock/preabort', [['Page.enable', {}]], { timeoutMs: 1000, signal: ac.signal }),
    (e) => e?.name === 'AbortError'
  )
  assert.equal(instances.length, 0)
})

test('cdpTraeCall：等待响应时取消会立即失败并关闭连接', async () => {
  instances.length = 0
  instances._behavior = 'timeout'
  const ac = new AbortController()
  const reason = new Error('user cancel')
  const p = assert.rejects(
    cdpTraeCall('ws://mock/aborting', [['Page.enable', {}]], { timeoutMs: 1000, signal: ac.signal }),
    (e) => e === reason
  )
  setTimeout(() => ac.abort(reason), 20)
  await p
})
