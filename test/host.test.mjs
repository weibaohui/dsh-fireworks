/**
 * dsh-fireworks 宿主鉴权契约测试（issue #1）：新宿主 auth:'required' + owner
 * peer；旧宿主 requestRejection 回退；connection 缺失/异常路径。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const Host = require('../src/index.js')

function makeHarness(options = {}) {
  const routes = []
  const cleanups = []
  const authCalls = { requestRejection: 0, admit: 0 }
  const mode = options.mode || 'legacy'
  let connection
  if (Object.prototype.hasOwnProperty.call(options, 'connection')) {
    connection = options.connection
  } else if (mode === 'new') {
    // 新宿主 fixture 显式挂上两个旧 API 探针：新宿主路径绝不能调用它们。
    connection = {
      requestRejection: () => { authCalls.requestRejection += 1; return 403 },
      admit: () => { authCalls.admit += 1; return { rejection: 403 } },
    }
  } else {
    connection = {
      requestRejection: () => {
        authCalls.requestRejection += 1
        return options.rejection
      },
    }
  }
  const ctx = {
    storageDomain: {
      open: async () => ({
        table: () => ({ get: () => null, put: async () => {} }),
        close: async () => {},
      }),
    },
    webServer: { register: (route) => { routes.push(route); return () => {} } },
    effect: (fn) => {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    on: () => () => {},
    logger: { info() {}, warn() {} },
  }
  if (connection !== undefined) ctx.connection = connection
  Host.apply(ctx)
  const route = routes.find((item) => item.path === '/dsh-fireworks/api')
  assert.ok(route, 'the API route must be registered')
  return {
    routes,
    ctx,
    route,
    getAuthCalls: () => ({ ...authCalls }),
    dispose: () => { for (const cleanup of cleanups) try { cleanup() } catch {} },
  }
}

function mockReq(method, url, body) {
  const handlers = {}
  const req = {
    method,
    url,
    headers: {},
    on(event, fn) { handlers[event] = fn; return this },
    emit(event, ...args) { if (handlers[event]) handlers[event](...args) },
    destroy() {},
  }
  queueMicrotask(() => {
    if (body !== undefined && handlers.data) {
      handlers.data(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)))
    }
    if (handlers.end) handlers.end()
  })
  return req
}

function mockRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = {}
      for (const [key, value] of Object.entries(headers || {})) this.headers[key.toLowerCase()] = value
    },
    write(chunk) { this.body += String(chunk); return true },
    end(chunk) { if (chunk !== undefined) this.body += String(chunk) },
  }
}

// 测试直接调用插件 handler，只覆盖「进入 handler 后」的鉴权拒绝（非空 JSON）。
// DSH 0.3 宿主在进入 handler 前的准入失败会直接返回纯文本（准入无 peer 时
// 503、peer 已中止时 401；真实组合下无凭据通常由 connection 返回 401），该路径
// 由宿主负责，不在下列 JSON 断言范围内。
async function call(route, method, url, body, options = {}) {
  const req = mockReq(method, url, body)
  const res = mockRes()
  // 新宿主固定传 (req, res, peer)；旧宿主只传 (req, res)。
  if (options.mode === 'new') await route.handler(req, res, options.peer)
  else await route.handler(req, res)
  let json = null
  if (res.body) {
    try { json = JSON.parse(res.body) } catch { /* 非 JSON 由原始体断言负责 */ }
  }
  return { status: res.status, headers: res.headers, rawBody: res.body, json }
}

const ownerPeer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })

function assertJsonError(res, status, pattern) {
  assert.equal(res.status, status)
  assert.match(res.headers['content-type'] || '', /^application\/json/)
  assert.match(res.headers['cache-control'] || '', /no-store/)
  assert.notEqual(res.rawBody, '', '插件 handler 内的鉴权拒绝必须是非空 JSON')
  assert.ok(res.json && typeof res.json === 'object', '插件 handler 内的鉴权拒绝必须是 JSON 对象')
  assert.equal(typeof res.json.error, 'string')
  assert.ok(res.json.error.length > 0)
  if (pattern) assert.match(res.json.error, pattern)
}

test('新宿主：路由声明 auth required，owner peer 放行配置读写与试放且不调用旧 connection API', async () => {
  const env = makeHarness({ mode: 'new' })
  try {
    assert.equal(env.route.auth, 'required')
    assert.equal(env.route.kind, 'prefix')

    const read = await call(env.route, 'GET', '/dsh-fireworks/api/config', undefined, { mode: 'new', peer: ownerPeer() })
    assert.equal(read.status, 200)
    assert.match(read.headers['content-type'], /^application\/json/)
    assert.equal(read.json.enabled, true)
    assert.equal(read.json.intensity, 1)

    const saved = await call(env.route, 'POST', '/dsh-fireworks/api/config', {
      intensity: 2.2,
      region: 'fullscreen',
      categories: { turn: false },
    }, { mode: 'new', peer: ownerPeer() })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.intensity, 2.2)
    assert.equal(saved.json.region, 'fullscreen')
    assert.equal(saved.json.categories.turn, false)

    const readBack = await call(env.route, 'GET', '/dsh-fireworks/api/config', undefined, { mode: 'new', peer: ownerPeer() })
    assert.equal(readBack.json.intensity, 2.2)

    const fired = await call(env.route, 'POST', '/dsh-fireworks/api/test', {
      category: 'milestone',
      magnitude: 0.5,
    }, { mode: 'new', peer: ownerPeer() })
    assert.equal(fired.status, 200)
    assert.deepEqual(fired.json, { ok: true, category: 'milestone', magnitude: 0.5 })

    assert.deepEqual(env.getAuthCalls(), { requestRejection: 0, admit: 0 })
  } finally {
    env.dispose()
  }
})

test('新宿主（直接调用插件 handler）：无 peer / 非 owner / 已中止 peer 返回非空 JSON 403/401', async () => {
  const env = makeHarness({ mode: 'new' })
  try {
    const cases = [
      { peer: undefined, status: 403, pattern: /peer/i },
      { peer: null, status: 403, pattern: /peer/i },
      { peer: {}, status: 403, pattern: /owner/i },
      { peer: { principal: { kind: 'user' } }, status: 403, pattern: /owner/i },
      { peer: { principal: { kind: 'owner' }, signal: AbortSignal.abort() }, status: 401, pattern: /unauthorized/i },
    ]
    for (const item of cases) {
      const res = await call(env.route, 'GET', '/dsh-fireworks/api/config', undefined, {
        mode: 'new',
        peer: item.peer,
      })
      assertJsonError(res, item.status, item.pattern)
    }
    assert.deepEqual(env.getAuthCalls(), { requestRejection: 0, admit: 0 })
  } finally {
    env.dispose()
  }
})

test('新宿主：connection getter 抛错也不影响 owner peer 读取配置', async () => {
  const env = makeHarness({ mode: 'new' })
  try {
    Object.defineProperty(env.ctx, 'connection', {
      configurable: true,
      get() { throw new Error('connection getter exploded') },
    })
    const res = await call(env.route, 'GET', '/dsh-fireworks/api/config', undefined, {
      mode: 'new',
      peer: ownerPeer(),
    })
    assert.equal(res.status, 200)
    assert.equal(res.json.enabled, true)
  } finally {
    env.dispose()
  }
})

test('旧宿主（插件 handler 路径）：requestRejection 状态码保留且返回非空 JSON', async () => {
  for (const status of [401, 403, 503]) {
    const env = makeHarness({ rejection: status })
    try {
      const res = await call(env.route, 'GET', '/dsh-fireworks/api/config')
      assertJsonError(
        res,
        status,
        status === 401 ? /unauthorized/i : status === 503 ? /unavailable/i : /forbidden/i,
      )
      assert.deepEqual(env.getAuthCalls(), { requestRejection: 1, admit: 0 })
    } finally {
      env.dispose()
    }
  }
  const allowed = makeHarness({ rejection: undefined })
  try {
    const ok = await call(allowed.route, 'GET', '/dsh-fireworks/api/config')
    assert.equal(ok.status, 200)
    assert.equal(ok.json.enabled, true)
    assert.deepEqual(allowed.getAuthCalls(), { requestRejection: 1, admit: 0 })
  } finally {
    allowed.dispose()
  }
})

test('旧宿主：connection 缺失或无鉴权 API 时放行', async () => {
  for (const connection of [undefined, null, {}, { requestRejection: 'not-a-function' }]) {
    const env = makeHarness({ connection })
    try {
      const res = await call(env.route, 'GET', '/dsh-fireworks/api/config')
      assert.equal(res.status, 200)
      assert.match(res.headers['content-type'], /^application\/json/)
      assert.equal(res.json.enabled, true)
    } finally {
      env.dispose()
    }
  }
})

test('旧宿主：connection 访问抛错或 requestRejection 抛错时 fail-closed 403 JSON', async () => {
  const throwingCall = makeHarness({
    connection: { requestRejection: () => { throw new Error('trust service exploded') } },
  })
  try {
    assertJsonError(
      await call(throwingCall.route, 'GET', '/dsh-fireworks/api/config'),
      403,
      /trust check failed/i,
    )
  } finally {
    throwingCall.dispose()
  }

  const throwingGetter = makeHarness()
  try {
    Object.defineProperty(throwingGetter.ctx, 'connection', {
      configurable: true,
      get() { throw new Error('connection getter exploded') },
    })
    assertJsonError(
      await call(throwingGetter.route, 'GET', '/dsh-fireworks/api/config'),
      403,
      /trust check failed/i,
    )
  } finally {
    throwingGetter.dispose()
  }

  const admitOnly = makeHarness({ connection: { admit: () => ({}) } })
  try {
    assertJsonError(
      await call(admitOnly.route, 'GET', '/dsh-fireworks/api/config'),
      403,
      /peer/i,
    )
  } finally {
    admitOnly.dispose()
  }
})

test('旧宿主：connection.requestRejection / connection.admit 属性 getter 抛错时返回 JSON 403', async () => {
  const getterCases = [
    {
      label: 'requestRejection getter',
      connection: { get requestRejection() { throw new Error('requestRejection getter exploded') } },
    },
    {
      label: 'admit getter（无 requestRejection）',
      connection: { get admit() { throw new Error('admit getter exploded') } },
    },
    {
      label: 'admit getter（requestRejection 不可调用）',
      connection: { requestRejection: 'not-a-function', get admit() { throw new Error('admit getter exploded') } },
    },
  ]
  for (const item of getterCases) {
    const env = makeHarness({ connection: item.connection })
    try {
      const res = await call(env.route, 'GET', '/dsh-fireworks/api/config')
      assertJsonError(res, 403, /trust check failed/i)
    } finally {
      env.dispose()
    }
  }
})

test('旧宿主：存在可调用 requestRejection 时不读取 admit getter（保持短路顺序）', async () => {
  const connection = {
    requestRejection: () => undefined,
    get admit() { throw new Error('admit getter must not be read') },
  }
  const env = makeHarness({ connection })
  try {
    const res = await call(env.route, 'GET', '/dsh-fireworks/api/config')
    assert.equal(res.status, 200)
    assert.equal(res.json.enabled, true)
  } finally {
    env.dispose()
  }
})

test('旧宿主：依赖 this 的 requestRejection / admit 方法保持 receiver 绑定（放行与原状态码拒绝）', async () => {
  // 模拟真实旧宿主 Cordis service：requestRejection 内部调用 this.admit。
  // 若解构后裸调用，this 丢失 → TypeError → 被 catch 成 403 trust check failed。
  const allowing = {
    allow: true,
    admit(req) { return this.allow ? undefined : 401 },
    requestRejection(req) { return this.admit(req) },
  }
  const envAllowing = makeHarness({ connection: allowing })
  try {
    const res = await call(envAllowing.route, 'GET', '/dsh-fireworks/api/config')
    assert.equal(res.status, 200)
    assert.equal(res.json.enabled, true)
  } finally {
    envAllowing.dispose()
  }

  const rejecting = {
    rejection: 403,
    admit() { return this.rejection },
    requestRejection() { return this.admit() },
  }
  const envRejecting = makeHarness({ connection: rejecting })
  try {
    const res = await call(envRejecting.route, 'GET', '/dsh-fireworks/api/config')
    assertJsonError(res, 403, /connection trust check rejected/i)
    assert.doesNotMatch(res.json.error, /trust check failed/i)
  } finally {
    envRejecting.dispose()
  }
})
