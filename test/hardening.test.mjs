import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { Readable } from 'node:stream'
import test from 'node:test'
import { driver, MuseDriver, SELECTORS, parseUsage, redactError, resolveProfileDir, _museCapSync } from '../muse-driver.mjs'
import { startShim, resolveShimToken } from '../muse-openai-shim.mjs'

test('readLast strips only a standalone usage suffix', async (t) => {
  let text = ''
  t.mock.method(driver, 'requirePage', async () => ({
    url: () => 'https://muse.ai/',
    locator: () => ({ count: async () => 1, last: () => ({ innerText: async () => text }) }),
  }))
  t.mock.method(driver, 'gotoApp', async () => {})
  for (const [raw, expected] of [
    ['  BRIDGEPING-7K42X9\n\n227.9k in / 53 out  ', 'BRIDGEPING-7K42X9'],
    ['answer\n\n123k in / 45 out', 'answer'],
    ['answer\r\n\r\n 1,234 IN / 2.5K OUT', 'answer'],
    ['answer\n12 in/45 out', 'answer'],
    ['answer\n\n1.2m\u00a0in / 1,234 out', 'answer'],
    ['123k in / 45 out', ''],
    ['answer\n\n123k in / 45 out\nmore content', 'answer\n\n123k in / 45 out\nmore content'],
    ['Example: 123k in / 45 out', 'Example: 123k in / 45 out'],
    ['```text\n123k in / 45 out\n```', '```text\n123k in / 45 out\n```'],
    ['answer\n123k in / 45 output', 'answer\n123k in / 45 output'],
  ]) {
    text = raw
    const result = await driver.readLast()
    assert.equal(result.reply, expected, raw)
    assert.deepEqual(result.messages, [expected])
  }
})

for (const method of ['chat', 'chatStream']) {
  test(`${method} cleans replies, messages and cumulative deltas before emitting`, async (t) => {
    const raw = 'BRIDGEPING-7K42X9\n\n227.9k in / 53 out'
    let counts = 0
    const assistant = {
      count: async () => counts++ === 0 ? 0 : 1,
      last: () => ({ innerText: async () => raw }),
      evaluateAll: async (fn, start) => fn([{ innerText: raw }], start),
    }
    const page = {
      url: () => 'https://muse.ai/',
      keyboard: { press: async () => {}, insertText: async () => {}, type: async () => {} },
      locator: (selector) => {
        if (selector === SELECTORS.assistant) return assistant
        if (selector === SELECTORS.editor) return { first: () => ({ click: async () => {} }) }
        return { count: async () => 0 }
      },
    }
    t.mock.method(driver, 'requirePage', async () => page)
    t.mock.method(driver, 'gotoApp', async () => {})
    t.mock.method(driver, 'waitForComposer', async () => {})
    t.mock.method(driver, 'composerText', async () => '')
    // Advance only this fake browser's polling; never launch Chrome or wait for real timers.
    t.mock.method(globalThis, 'setTimeout', (fn) => { fn(); return 0 })
    let clock = 0
    t.mock.method(Date, 'now', () => clock += 500)
    const deltas = []
    const result = await driver[method]('test prompt', { onDelta: (full) => deltas.push(full) })
    assert.equal(result.reply, 'BRIDGEPING-7K42X9')
    assert.deepEqual(result.messages, ['BRIDGEPING-7K42X9'])
    assert.deepEqual(deltas, ['BRIDGEPING-7K42X9'])
    assert.deepEqual(result.usage, { prompt_tokens: 227900, completion_tokens: 53, total_tokens: 227953 })
    assert.equal(typeof result.timings.dispatched, 'number')
    assert.equal(typeof result.timings.settled, 'number')
    assert.ok(result.pollStats.ticks >= 1)
    assert.ok(result.pollStats.fallbackTicks >= 1) // no page.evaluate in this fake: legacy locator reads
  })
}

// Exercise the real HTTP handler entirely in memory, without binding a port or using Muse.
const TOKEN = 'test-only-token-with-at-least-32-characters'
function shimRequest(t, env = {}) {
  t.mock.method(http.Server.prototype, 'listen', function () { return this })
  const handler = startShim({ port: 0, env: { MUSE_SHIM_TOKEN: TOKEN, ...env } }).listeners('request')[0]
  return async (body, headers = {}, { method = 'POST', url = '/v1/chat/completions' } = {}) => {
    const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)])
    Object.assign(req, { method, url, headers: { host: '127.0.0.1:8787', authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers } })
    const res = Object.assign(new EventEmitter(), {
      headersSent: false, statusCode: 200, body: '', headers: {},
      setHeader(name, value) { this.headers[name] = value },
      writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers); this.headersSent = true },
      write(data) { this.body += data },
      end(data = '') { this.body += data; this.ended = true },
    })
    await handler(req, res)
    return res
  }
}

const requestBody = (tools = false) => ({
  model: 'muse', messages: [{ role: 'user', content: 'test prompt' }], stream: true,
  ...(tools ? { tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }] } : {}),
})

for (const source of ['header', 'body']) {
  for (const tools of [false, true]) {
    test(`missing ${source} target returns JSON 502 before SSE (tools=${tools})`, async (t) => {
      const request = shimRequest(t, { MUSE_ALLOW_PROMPT_TOOLS: tools ? '1' : '0' })
      const opens = t.mock.method(driver, '_openChat', async () => { throw new Error('no chat matching the requested target') })
      // Simulate the private preflight inside one driver queue entry, not the
      // obsolete public openChat() + chat() pair that caused the race.
      const lateOpen = async (_prompt, opts) => driver._serial(async () => {
        if (opts.chat !== undefined) await driver._openChat(opts.chat)
        opts.onReady?.()
        return { reply: '' }
      })
      const chats = t.mock.method(driver, 'chat', lateOpen)
      const streams = t.mock.method(driver, 'chatStream', lateOpen)
      const body = { ...requestBody(tools), ...(source === 'body' ? { chat: 'missing' } : {}) }
      const res = await request(body, source === 'header' ? { 'x-muse-chat': 'missing' } : {})
      assert.equal(res.statusCode, 502)
      assert.equal(res.headers['Content-Type'], 'application/json')
      assert.equal(JSON.parse(res.body).error.message, 'Muse error: no chat matching the requested target')
      assert.equal(res.ended, true)
      assert.equal(opens.mock.callCount(), 1)
      assert.equal(chats.mock.callCount() + streams.mock.callCount(), 1)
    })
  }
}

for (const tools of [false, true]) {
  test(`target is opened once, with files preserved and one SSE finish (tools=${tools})`, async (t) => {
    const request = shimRequest(t, { MUSE_ALLOW_PROMPT_TOOLS: tools ? '1' : '0' })
    const publicOpens = t.mock.method(driver, 'openChat', async () => { throw new Error('must not pre-open outside transaction') })
    const opens = t.mock.method(driver, '_openChat', async () => ({ ok: true }))
    let options
    const reply = async (_prompt, opts) => driver._serial(async () => {
      options = opts
      await driver._openChat(opts.chat)
      opts.onReady?.()
      opts.onDelta?.('clean reply')
      return { reply: 'clean reply' }
    })
    t.mock.method(driver, 'chat', reply)
    t.mock.method(driver, 'chatStream', reply)
    const body = { ...requestBody(tools), chat: 'body target', files: ['fixture.png'] }
    const res = await request(body, { 'x-muse-chat': '0' })
    assert.equal(opens.mock.callCount(), 1)
    assert.deepEqual(opens.mock.calls[0].arguments, [0])
    assert.equal(publicOpens.mock.callCount(), 0)
    assert.equal(options.chat, 0)
    assert.equal(options.newThread, false)
    assert.deepEqual(options.files, body.files)
    assert.equal(res.statusCode, 200)
    const events = res.body.trim().split('\n\n').map((event) => event.slice('data: '.length))
    assert.equal(events.pop(), '[DONE]')
    const chunks = events.map((event) => JSON.parse(event))
    assert.equal(chunks.map((c) => c.choices[0].delta.content || '').join(''), 'clean reply')
    assert.deepEqual(chunks.map((c) => c.choices[0].finish_reason).filter(Boolean), ['stop'])
  })
}

for (const scenario of ['new thread', 'current thread', 'non-stream']) {
  test(`${scenario} retains its existing target/files behavior`, async (t) => {
    const request = shimRequest(t)
    const opens = t.mock.method(driver, 'openChat', async () => { throw new Error('should not pre-open') })
    let options
    const reply = async (_prompt, opts) => { options = opts; opts.onReady?.(); return { reply: 'reply' } }
    t.mock.method(driver, 'chat', reply)
    t.mock.method(driver, 'chatStream', reply)
    const body = { ...requestBody(), messages: [{ role: 'user', content: '' }], files: ['fixture.png'] }
    if (scenario !== 'current thread') body.chat = 'missing'
    if (scenario === 'non-stream') body.stream = false
    const headers = scenario === 'new thread' ? { 'x-muse-thread': 'new' } : {}
    const res = await request(body, headers)
    assert.equal(res.statusCode, 200)
    assert.equal(opens.mock.callCount(), 0)
    assert.equal(options.newThread, scenario === 'new thread')
    assert.equal(options.chat, body.chat)
    assert.deepEqual(options.files, body.files)
  })
}

const deferred = () => {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

test('concurrent target A/B requests keep open, send and collect in one transaction', async (t) => {
  const request = shimRequest(t)
  const openedA = deferred()
  const releaseA = deferred()
  const events = []
  const replies = new Map()
  let active = 'initial'
  let typed = ''
  const page = {
    url: () => `https://muse.ai/thread/${active}`,
    keyboard: {
      insertText: async (text) => { typed = text },
      type: async (text) => { typed = text },
      press: async (key) => {
        if (key !== 'Enter') return
        events.push(`send:${active}:${typed}`)
        replies.set(active, [...(replies.get(active) || []), `reply:${active}:${typed}`])
      },
    },
    locator: (selector) => {
      if (selector === SELECTORS.editor) return { first: () => ({ click: async () => {} }) }
      if (selector === SELECTORS.assistant) return {
        count: async () => (replies.get(active) || []).length,
        last: () => ({ innerText: async () => (replies.get(active) || []).at(-1) || '' }),
        evaluateAll: async (fn, start) => {
          events.push(`collect:${active}`)
          return fn((replies.get(active) || []).map((innerText) => ({ innerText })), start)
        },
      }
      return { count: async () => 0 }
    },
  }
  t.mock.method(driver, 'requirePage', async () => page)
  t.mock.method(driver, 'gotoApp', async () => {})
  t.mock.method(driver, 'waitForComposer', async () => {})
  t.mock.method(driver, 'composerText', async () => '')
  t.mock.method(driver, '_openChat', async (target) => {
    active = target
    events.push(`open:${target}`)
    if (target === 'A') { openedA.resolve(); await releaseA.promise }
  })
  t.mock.method(globalThis, 'setTimeout', (fn) => { fn(); return 0 })
  let clock = 0
  t.mock.method(Date, 'now', () => clock += 500)

  const a = request({ ...requestBody(), chat: 'A', messages: [{ role: 'user', content: 'promptA' }] })
  await openedA.promise
  const b = request({ ...requestBody(), chat: 'B', messages: [{ role: 'user', content: 'promptB' }] })
  // Let B enqueue its target lookup while A is still paused inside open(A).
  await new Promise((resolve) => setImmediate(resolve))
  releaseA.resolve()
  const [resA, resB] = await Promise.all([a, b])
  assert.deepEqual(events, ['open:A', 'send:A:promptA', 'collect:A', 'open:B', 'send:B:promptB', 'collect:B'])
  assert.match(resA.body, /reply:A:promptA/)
  assert.match(resB.body, /reply:B:promptB/)
})

for (const method of ['chat', 'chatStream']) {
  test(`${method} prioritizes newThread over an invalid target inside its transaction`, async (t) => {
    const local = new MuseDriver()
    const actions = []
    t.mock.method(local, 'requirePage', async () => ({}))
    t.mock.method(local, '_newChat', async () => actions.push('new'))
    t.mock.method(local, '_openChat', async () => { throw new Error('target must not be used') })
    t.mock.method(local, 'waitForComposer', async () => { throw new Error('stop before send') })
    await assert.rejects(local[method]('prompt', { newThread: true, chat: 'https://evil.example/thread/x' }), /stop before send/)
    assert.deepEqual(actions, ['new'])
  })
}

for (const url of ['/health', '/', '/v1/models', '/v1/muse/chats', '/v1/muse/chat', '/v1/muse/media', '/unknown']) {
  test(`Bearer authentication is required for ${url}`, async (t) => {
    const request = shimRequest(t)
    const res = await request(undefined, { authorization: '' }, { method: 'GET', url })
    assert.equal(res.statusCode, 401)
    assert.equal(JSON.parse(res.body).error.code, 'invalid_api_key')
    const wrong = await request(undefined, { authorization: 'Bearer wrong' }, { method: 'GET', url })
    assert.equal(wrong.statusCode, 401)
  })
}

test('shim startup fails closed without a valid token and on non-loopback bind', (t) => {
  t.mock.method(http.Server.prototype, 'listen', function () { return this })
  for (const token of ['', 'short', ' '.repeat(40), 'bad\n'.repeat(12)]) {
    assert.throws(() => startShim({ port: 0, env: { MUSE_SHIM_TOKEN: token } }), /requires MUSE_SHIM_TOKEN/)
  }
  assert.throws(() => startShim({ port: 0, host: '0.0.0.0', env: { MUSE_SHIM_TOKEN: TOKEN } }), /must be loopback/)
  const logs = []
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')))
  startShim({ port: 0, host: '0.0.0.0', env: { MUSE_SHIM_ALLOW_INSECURE: '1' } })
  assert.match(logs.join('\n'), /WARNING.*bypasses token/)
})

test('--serve-only exits with actionable error instead of starting without a token', () => {
  const child = spawnSync(process.execPath, ['muse-server.mjs', '--serve-only'], {
    cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 10000,
    env: { ...process.env, MUSE_SHIM_TOKEN: '', MUSE_SHIM_ALLOW_INSECURE: '', MUSE_SHIM_PORT: '8787' },
  })
  assert.equal(child.status, 1)
  assert.match(child.stderr, /requires MUSE_SHIM_TOKEN/)
  assert.doesNotMatch(child.stderr, /listening/)
})

test('MCP remains available when shim authentication is not configured', async () => {
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, ['muse-server.mjs'], {
    cwd: new URL('..', import.meta.url), stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, MUSE_SHIM_TOKEN: '', MUSE_SHIM_ALLOW_INSECURE: '', MUSE_SHIM_PORT: '8787' },
  })
  let stderr = '', stdout = ''
  child.stderr.on('data', (c) => { stderr += c })
  child.stdout.on('data', (c) => { stdout += c })
  const ended = new Promise((resolve, reject) => { child.on('exit', resolve); child.on('error', reject) })
  child.stdin.end()
  assert.equal(await ended, 0)
  assert.match(stderr, /MCP server ready on stdio/)
  assert.match(stderr, /WARNING: HTTP shim disabled/)
  assert.equal(stdout, '') // No non-JSON-RPC diagnostics on stdio.
})

test('Host allowlist rejects lookalikes and accepts IPv4, localhost and bracketed IPv6', async (t) => {
  const request = shimRequest(t)
  for (const host of ['evil.example', 'localhost.evil.example', '127.0.0.1.evil', 'user@localhost', 'localhost:80@evil', '']) {
    const res = await request(undefined, { host }, { method: 'GET', url: '/v1/models' })
    assert.equal(res.statusCode, 403, host)
  }
  for (const host of ['127.0.0.1', 'localhost:8787', '[::1]:8787', '[::1]']) {
    const res = await request(undefined, { host }, { method: 'GET', url: '/v1/models' })
    assert.equal(res.statusCode, 200, host)
    assert.equal(res.headers['Access-Control-Allow-Origin'], undefined)
  }
})

test('browser access is denied by default and CORS preflight exposes no data or wildcard', async (t) => {
  const request = shimRequest(t)
  const res = await request(undefined, { origin: 'https://app.example' }, { method: 'OPTIONS', url: '/v1/models' })
  assert.equal(res.statusCode, 403)
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined)
})

test('explicit allowed origins get metadata-only preflight; actual requests still require auth', async (t) => {
  const request = shimRequest(t, { MUSE_SHIM_ORIGINS: 'https://app.example' })
  const preflight = await request(undefined, { origin: 'https://app.example', authorization: '' }, { method: 'OPTIONS', url: '/v1/models' })
  assert.equal(preflight.statusCode, 204)
  assert.equal(preflight.headers['Access-Control-Allow-Origin'], 'https://app.example')
  assert.equal(preflight.body, '')
  const denied = await request(undefined, { origin: 'https://app.example', authorization: '' }, { method: 'GET', url: '/v1/models' })
  assert.equal(denied.statusCode, 401)
  const allowed = await request(undefined, { origin: 'https://app.example' }, { method: 'GET', url: '/v1/models' })
  assert.equal(allowed.statusCode, 200)
  assert.equal(allowed.headers['Access-Control-Allow-Origin'], 'https://app.example')
})

test('POST rejects non-JSON media types before driver work', async (t) => {
  const request = shimRequest(t)
  const chats = t.mock.method(driver, 'chatStream', async () => { throw new Error('must not run') })
  for (const type of ['', 'text/plain', 'application/jsonp', 'multipart/form-data']) {
    const res = await request(requestBody(), { 'content-type': type })
    assert.equal(res.statusCode, 415)
  }
  assert.equal(chats.mock.callCount(), 0)
})

test('health returns only the public service identity and boolean readiness fields', async (t) => {
  const request = shimRequest(t)
  t.mock.method(driver, 'statusSnapshot', async () => ({ browserRunning: true, loggedIn: true, composerReady: false,
    viewerId: 'private', profileDir: 'private', url: 'https://muse.ai/?token=secret' }))
  const res = await request(undefined, {}, { method: 'GET', url: '/health' })
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)))
  assert.deepEqual(JSON.parse(res.body), { ok: true, service: 'muse-chat-mcp', version, loggedIn: true, composerReady: false, browserRunning: true })
})

for (const method of ['chat', 'chatStream']) {
  test(`${method} rejects external/unsafe targets before preflight or send`, async (t) => {
    const local = new MuseDriver({ appUrl: 'https://configured.example/' })
    const goto = t.mock.fn(async () => {})
    t.mock.method(local, 'requirePage', async () => ({ goto }))
    const ready = t.mock.fn()
    for (const target of ['http://configured.example/thread/x', 'https://configured.example.evil/thread/x', 'https://evil.example/thread/x',
      'https://configured.example@evil.example/thread/x', 'javascript:alert(1)', '//evil.example/thread/x', 'https://configured.example/files/x']) {
      await assert.rejects(local[method]('prompt', { chat: target, onReady: ready }), /HTTPS thread URL/)
    }
    assert.equal(ready.mock.callCount(), 0)
    assert.equal(goto.mock.callCount(), 0)
  })
}

test('openChat uses the configured origin for thread URL/UUID and gotoApp rejects prefix lookalikes', async (t) => {
  const local = new MuseDriver({ appUrl: 'https://configured.example/home' })
  let current = 'https://configured.example.evil/thread/x'
  const goto = t.mock.fn(async (url) => { current = url })
  t.mock.method(local, 'requirePage', async () => ({ url: () => current, goto }))
  t.mock.method(local, 'waitForComposer', async () => {})
  t.mock.method(globalThis, 'setTimeout', (fn) => { fn(); return 0 })
  await local.gotoApp()
  assert.equal(current, 'https://configured.example/home')
  const uuid = '12345678-1234-1234-1234-123456789012'
  await local.openChat(uuid)
  assert.equal(current, `https://configured.example/thread/${uuid}`)
  await local.openChat('https://configured.example/thread/xyz')
  assert.equal(current, 'https://configured.example/thread/xyz')
})

test('attachment URLs require HTTPS, including redirects; explicit local paths and buffers remain supported', async (t) => {
  const local = new MuseDriver()
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response('bytes', { status: 200 }))
  for (const url of ['http://files.example/x', 'file:///private.txt', 'data:text/plain;base64,eA==', 'ftp://files.example/x', '/local/path']) {
    await assert.rejects(local._toFilePayloads([{ url }]), /must be HTTPS/)
  }
  assert.equal(fetchMock.mock.callCount(), 0)
  const files = await local._toFilePayloads([{ path: 'fixture.png' }, { name: 'x', buffer: 'eA==' }, { url: 'https://files.example/x' }])
  assert.equal(files[0], 'fixture.png')
  assert.equal(files[1].buffer.toString(), 'x')
  assert.equal(files[2].buffer.toString(), 'bytes')
  fetchMock.mock.mockImplementation(async () => new Response('', { status: 302, headers: { location: 'http://files.example/x' } }))
  await assert.rejects(local._toFilePayloads([{ url: 'https://files.example/x' }]), /redirect must remain HTTPS/)
})

test('concurrent HTTP idempotency keys join once, replay, and conflict on changed fingerprint', async (t) => {
  const request = shimRequest(t)
  const sent = deferred(), release = deferred()
  const key = 'concurrent-http-test'
  const run = t.mock.method(driver, '_run', async (_prompt, opts) => {
    opts.onReady?.()
    opts.onDispatched?.()
    sent.resolve()
    await release.promise
    opts.onDelta?.('one send')
    return { reply: 'one send' }
  })
  const a = request(requestBody(), { 'idempotency-key': key })
  await sent.promise
  assert.equal(driver._operations.get(key).state, 'dispatched')
  const b = request(requestBody(), { 'idempotency-key': key })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(run.mock.callCount(), 1)
  release.resolve()
  const responses = await Promise.all([a, b, request(requestBody(), { 'idempotency-key': key })])
  for (const res of responses) { assert.equal(res.statusCode, 200); assert.match(res.body, /one send/) }
  assert.equal(run.mock.callCount(), 1)
  const conflict = await request({ ...requestBody(), chat: 'changed' }, { 'idempotency-key': key })
  assert.equal(conflict.statusCode, 409)
  assert.equal(JSON.parse(conflict.body).error.code, 'idempotency_conflict')
})

test('ledger retains uncertain dispatched failures, expires after five minutes and does not dedupe without a key', async (t) => {
  const local = new MuseDriver()
  let clock = 1000, sends = 0
  t.mock.method(Date, 'now', () => clock)
  t.mock.method(local, '_run', async (_prompt, opts) => {
    opts.onDispatched?.(); sends++
    if (sends === 1) throw new Error('send uncertain')
    return { reply: 'ok' }
  })
  await assert.rejects(local.chat('x', { operationId: 'op' }), (err) => err.dispatched && /uncertain/.test(err.message))
  await assert.rejects(local.chatStream('x', { operationId: 'op' }), /uncertain/)
  assert.equal(sends, 1)
  clock += 300001
  await local.chat('x', { operationId: 'op' })
  await Promise.all([local.chat('x'), local.chat('x')])
  assert.equal(sends, 4)
})

test('ledger fingerprint detects file content, model and target changes', async (t) => {
  const local = new MuseDriver()
  t.mock.method(local, '_run', async () => ({ reply: 'ok' }))
  const opts = { operationId: 'files', model: 'muse', chat: 'A', files: [{ name: 'fixture', buffer: 'eA==' }] }
  await local.chat('prompt', opts)
  for (const change of [{ model: 'muse-spark-1.3' }, { chat: 'B' }, { files: [{ name: 'fixture', buffer: 'eQ==' }] }]) {
    await assert.rejects(local.chat('prompt', { ...opts, ...change }), (err) => err.statusCode === 409)
  }
})

for (const [result, status, code] of [
  [{ timedOut: true }, 504, 'muse_timeout'],
  [{ needsApproval: true }, 409, 'approval_required'],
  [{ error: 'assistant failed' }, 502, 'muse_error'],
]) {
  for (const partial of ['', 'partial reply']) {
    test(`non-stream terminal ${code} is HTTP ${status}, even with partial=${!!partial}`, async (t) => {
      const request = shimRequest(t)
      t.mock.method(driver, 'chat', async () => ({ reply: partial, ...result }))
      const res = await request({ ...requestBody(), stream: false })
      assert.equal(res.statusCode, status)
      assert.equal(JSON.parse(res.body).error.code, code)
      assert.doesNotMatch(res.body, /finish_reason/)
    })
    test(`stream terminal ${code} emits a structured error, not a fake stop (partial=${!!partial})`, async (t) => {
      const request = shimRequest(t)
      t.mock.method(driver, 'chatStream', async (_prompt, opts) => {
        opts.onReady()
        if (partial) opts.onDelta(partial)
        return { reply: partial, ...result }
      })
      const res = await request(requestBody())
      assert.equal(res.statusCode, 200)
      assert.match(res.body, /event: error/)
      assert.match(res.body, new RegExp(`"code":"${code}"`))
      assert.doesNotMatch(res.body, /"finish_reason":"stop"|\[DONE\]/)
      assert.equal(res.ended, true)
    })
  }
}

test('pre-dispatch driver exception stays JSON 502 and signed queries are redacted', async (t) => {
  const request = shimRequest(t)
  const logs = []
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')))
  t.mock.method(driver, 'chatStream', async () => { throw new Error('fetch https://host.example/path?token=secret-value failed') })
  const res = await request(requestBody())
  assert.equal(res.statusCode, 502)
  assert.equal(res.headers['Content-Type'], 'application/json')
  assert.doesNotMatch(res.body + logs.join(' '), /secret-value/)
})

test('unknown model is rejected and tools are ignored unless explicitly enabled', async (t) => {
  const request = shimRequest(t)
  let prompt
  const chats = t.mock.method(driver, 'chat', async (text) => { prompt = text; return { reply: 'normal text' } })
  const unknown = await request({ ...requestBody(), model: 'not-advertised', stream: false })
  assert.equal(unknown.statusCode, 404)
  assert.equal(JSON.parse(unknown.body).error.code, 'model_not_found')
  assert.equal(chats.mock.callCount(), 0)
  const res = await request({ ...requestBody(true), stream: false })
  assert.equal(res.statusCode, 200)
  assert.equal(prompt, 'test prompt')
  assert.equal(JSON.parse(res.body).choices[0].message.content, 'normal text')
})

test('developer is merged with system and attachments come only from the latest user/tool turn', async (t) => {
  const request = shimRequest(t)
  let prompt, files
  t.mock.method(driver, 'chat', async (p, opts) => { prompt = p; files = opts.files; return { reply: 'ok' } })
  await request({ model: 'muse', files: ['explicit.png'], messages: [
    { role: 'system', content: 'System' }, { role: 'developer', content: 'Developer' },
    { role: 'user', content: [{ type: 'text', text: 'old' }, { type: 'image_url', image_url: { url: 'https://files.example/old' } }] },
    { role: 'assistant', content: 'previous assistant' },
    { role: 'tool', content: [{ type: 'text', text: 'Latest' }, { type: 'file', file: { file_url: 'https://files.example/current' } }] },
  ] })
  assert.equal(prompt, 'System\n\nDeveloper\n\nLatest')
  assert.deepEqual(files, ['explicit.png', { url: 'https://files.example/current' }])
  assert.doesNotMatch(prompt, /###|ASSISTANT|continue the conversation|previous assistant/)
})

for (const stream of [false, true]) {
  test(`shim uses driver UI usage rather than estimates (stream=${stream})`, async (t) => {
    const request = shimRequest(t)
    const usage = { prompt_tokens: 243200, completion_tokens: 34, total_tokens: 243234 }
    const reply = async (_prompt, opts) => { opts.onReady?.(); return { reply: 'reply', usage } }
    t.mock.method(driver, 'chat', reply)
    t.mock.method(driver, 'chatStream', reply)
    const res = await request({ ...requestBody(), stream, stream_options: { include_usage: true } })
    if (!stream) assert.deepEqual(JSON.parse(res.body).usage, usage)
    else {
      const chunks = res.body.split('\n').filter((line) => line.startsWith('data: {')).map((line) => JSON.parse(line.slice(6)))
      assert.deepEqual(chunks.find((c) => c.usage).usage, usage)
    }
  })
}

test('usage parser handles decimal k/m and does not consume embedded examples', () => {
  assert.deepEqual(parseUsage('answer\n243.2k in / 34 out'), { prompt_tokens: 243200, completion_tokens: 34, total_tokens: 243234 })
  assert.deepEqual(parseUsage('1.2M in / 1,234 out'), { prompt_tokens: 1200000, completion_tokens: 1234, total_tokens: 1201234 })
  assert.equal(parseUsage('Example: 123 in / 45 out'), undefined)
  assert.equal(parseUsage('```\n123 in / 45 out\n```'), undefined)
})

test('filtered listChats preserves raw row indices for openChat', async (t) => {
  const local = new MuseDriver()
  let opened
  const rows = ['Other', '', 'Wanted'].map((innerText) => ({ innerText, getAttribute: () => '' }))
  const page = { url: () => 'https://muse.ai/', locator: () => ({
    evaluateAll: async (fn) => fn(rows),
    nth: (index) => ({ count: async () => 1, click: async () => { opened = index } }),
  }) }
  t.mock.method(local, 'requirePage', async () => page)
  t.mock.method(local, 'gotoApp', async () => {})
  t.mock.method(local, 'waitForComposer', async () => {})
  t.mock.method(globalThis, 'setTimeout', (fn) => { fn(); return 0 })
  const { chats } = await local.listChats('wanted')
  assert.deepEqual(chats.map((c) => c.index), [2])
  await local.openChat(chats[0].index)
  assert.equal(opened, 2)
})

test('profile resolution prefers explicit env, then existing legacy directory, then OS data', (t) => {
  t.mock.method(fs, 'existsSync', () => false)
  assert.equal(resolveProfileDir({ env: { MUSE_PROFILE_DIR: 'custom' } }), path.resolve('custom'))
  assert.equal(resolveProfileDir({ env: { LOCALAPPDATA: 'local-data' }, platform: 'win32', repoDir: 'repo', home: 'home' }), path.join('local-data', 'muse-chat-mcp', 'profile'))
  assert.equal(resolveProfileDir({ env: {}, platform: 'linux', repoDir: 'repo', home: 'home' }), path.join('home', '.local', 'share', 'muse-chat-mcp', 'profile'))
  fs.existsSync.mock.mockImplementation(() => true)
  t.mock.method(fs, 'statSync', () => ({ isDirectory: () => true }))
  assert.equal(resolveProfileDir({ env: {}, repoDir: 'repo' }), path.join('repo', '.muse-profile'))
})

test('CLI refuses an unrelated healthy listener without sending a prompt or auto-starting', async (t) => {
  const { spawn } = await import('node:child_process')
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, service: 'unrelated-listener' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const child = spawn(process.execPath, ['muse-cli.mjs', '--base', `http://127.0.0.1:${server.address().port}/v1`, 'private prompt'], {
    cwd: new URL('..', import.meta.url), env: { ...process.env, MUSE_SHIM_TOKEN: TOKEN, MUSE_CLI_AUTOSTART: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (c) => { stderr += c })
  const exit = await new Promise((resolve, reject) => { child.on('exit', resolve); child.on('error', reject) })
  assert.equal(exit, 1)
  assert.match(stderr, /Refusing an unrelated HTTP listener/)
  assert.deepEqual(requests, ['/health'])
})

test('error redaction removes URL userinfo, queries and fragments', () => {
  const error = redactError('failed https://user:pass@host.example/path?token=secret#fragment')
  assert.doesNotMatch(error, /user|pass|secret|fragment/)
  assert.match(error, /host.example\/path/)
})

// Tier 1+2: single-evaluate tick backed by the in-page observer snapshot,
// timings/pollStats on the result, and observer teardown after the run.
test('evaluate tick uses observer snapshot, returns timings/pollStats and cleans up', async (t) => {
  const raw = 'STREAMOK-9\n\n12k in / 34 out'
  const state = { stop: true, show: false }
  const el = { innerText: raw, textContent: raw }
  const win = {}
  const fakeDoc = {
    body: { isConnected: true },
    querySelector: (s) => {
      if (s === SELECTORS.stopButton) return state.stop ? { innerText: '', getClientRects: () => [{}] } : null
      if (s === SELECTORS.editor) return { innerText: '' }
      return null
    },
    querySelectorAll: (s) => (s === SELECTORS.assistant ? (state.show ? [el] : []) : []),
  }
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible' })
  t.after(() => { delete globalThis.getComputedStyle })
  let observer = null
  class FakeObserver {
    constructor(cb) { this.cb = cb }
    observe() {}
    disconnect() { this.disconnected = true }
  }
  globalThis.window = win
  globalThis.document = fakeDoc
  globalThis.MutationObserver = FakeObserver
  t.after(() => { delete globalThis.window; delete globalThis.document; delete globalThis.MutationObserver })

  const page = {
    url: () => 'https://muse.ai/',
    evaluate: async (fn, arg) => fn(arg),
    keyboard: {
      press: async () => { state.stop = false; state.show = true; observer?.cb() },
      insertText: async () => {},
      type: async () => {},
    },
    locator: (selector) => {
      if (selector === SELECTORS.assistant) {
        return { count: async () => 0, evaluateAll: async (fn, start) => fn([el], start) }
      }
      if (selector === SELECTORS.editor) return { first: () => ({ click: async () => {} }) }
      return { count: async () => 0 }
    },
  }
  const realObserver = FakeObserver
  globalThis.MutationObserver = class extends realObserver { constructor(cb) { super(cb); observer = this } }
  t.mock.method(driver, 'requirePage', async () => page)
  t.mock.method(driver, 'gotoApp', async () => {})
  t.mock.method(driver, 'waitForComposer', async () => {})
  t.mock.method(globalThis, 'setTimeout', (fn) => { fn(); return 0 })
  let clock = 0
  t.mock.method(Date, 'now', () => clock += 500)

  const deltas = []
  const result = await driver.chatStream('test prompt', { onDelta: (full) => deltas.push(full) })
  assert.equal(result.reply, 'STREAMOK-9')
  assert.deepEqual(result.messages, ['STREAMOK-9'])
  assert.deepEqual(deltas, ['STREAMOK-9'])
  assert.deepEqual(result.usage, { prompt_tokens: 12000, completion_tokens: 34, total_tokens: 12034 })
  for (const key of ['composer_ready', 'prompt_ready', 'dispatched', 'send_confirmed', 'first_assistant_seen', 'first_delta', 'settled']) {
    assert.equal(typeof result.timings[key], 'number', `timings.${key}`)
  }
  const order = ['composer_ready', 'prompt_ready', 'dispatched', 'send_confirmed', 'first_assistant_seen', 'first_delta', 'settled']
  for (let i = 1; i < order.length; i++) assert.ok(result.timings[order[i]] >= result.timings[order[i - 1]], order[i])
  assert.ok(result.timings.last_change >= result.timings.dispatched && result.timings.last_change <= result.timings.settled)
  assert.ok(result.pollStats.evaluateCalls >= 2, JSON.stringify(result.pollStats))
  assert.ok(result.pollStats.observerTicks >= 1, JSON.stringify(result.pollStats))
  assert.equal(observer.disconnected, true)
  assert.equal(win.__museCap, undefined)
  assert.equal(win.__museCapObs, undefined)
})

test('readChat enforces count + total-char budget inside the page', async (t) => {
  const els = Array.from({ length: 10 }, () => ({
    innerText: 'x'.repeat(1500),
    getAttribute: () => 'assistant',
    querySelectorAll: () => [],
  }))
  const page = {
    url: () => 'https://muse.ai/',
    locator: (selector) => selector === SELECTORS.message
      ? { evaluateAll: async (fn, arg) => fn(els, arg) }
      : { count: async () => 0 },
  }
  t.mock.method(driver, 'requirePage', async () => page)
  const result = await driver.readChat()
  assert.equal(result.count, 10)
  assert.equal(result.messages.length, 8) // 8 x 1500 chars = 12000 budget; newest kept
  assert.equal(result.truncated, true)
  assert.ok(result.messages.reduce((n, m) => n + m.text.length, 0) <= 12000)

  const longPage = {
    url: () => 'https://muse.ai/',
    locator: () => ({
      evaluateAll: async (fn, arg) => fn([{ innerText: 'y'.repeat(5000), getAttribute: () => 'user', querySelectorAll: () => [] }], arg),
    }),
  }
  t.mock.method(driver, 'requirePage', async () => longPage)
  const long = await driver.readChat()
  assert.equal(long.messages.length, 1)
  assert.equal(long.messages[0].text.length, 2000)
  assert.equal(long.messages[0].truncated, true)
})

test('_gotoChecked rejects a redirect outside the app origin', async (t) => {
  let current = 'https://muse.ai/'
  const page = {
    url: () => current,
    goto: async () => { current = 'https://evil.example/phish' },
  }
  t.mock.method(driver, 'requirePage', async () => page)
  await assert.rejects(
    () => driver.openChat('https://muse.ai/thread/123e4567-e89b-12d3-a456-426614174000'),
    /outside the configured MUSE_URL origin/,
  )
})

test('waitForComposer uses waitForFunction for aria-busy, not locator polls', async (t) => {
  let getAttributeCalls = 0
  let waitForFunctionCalls = 0
  const page = {
    locator: (selector) => ({
      first: () => ({
        waitFor: async () => {},
        getAttribute: async () => { getAttributeCalls++; return 'true' },
      }),
    }),
    waitForFunction: async (fn, arg) => {
      waitForFunctionCalls++
      assert.equal(arg, SELECTORS.composerRoot)
      globalThis.document = { querySelector: () => ({ getAttribute: () => 'false' }) }
      try { assert.equal(fn(arg), true) } finally { delete globalThis.document }
    },
  }
  t.mock.method(driver, 'requirePage', async () => page)
  await driver.waitForComposer()
  assert.equal(waitForFunctionCalls, 1)
  assert.equal(getAttributeCalls, 0)
})

test('statusSnapshot serves cached health without queueing a probe', async (t) => {
  driver.ctx = {}
  driver.page = { isClosed: () => false, url: () => 'https://muse.ai/thread/1' }
  driver._statusCache = { browserRunning: true, url: 'https://muse.ai/', loggedIn: true, viewerId: 'v1', composerReady: true, profileDir: 'P', headless: false }
  t.after(() => { driver.ctx = null; driver.page = null; driver._statusCache = null })
  t.mock.method(driver, 'checkAuth', async () => { throw new Error('must not probe') })
  const s = await driver.statusSnapshot()
  assert.equal(s.loggedIn, true)
  assert.equal(s.url, 'https://muse.ai/thread/1')
  assert.equal(s.composerReady, true)
})

test('_ensureThreadRows clicks the Side chats toggle when rows are absent', async (t) => {
  const local = new MuseDriver()
  let waits = 0
  let clicked = false
  const fakeButton = { getAttribute: () => 'Side chats', textContent: '', click: () => { clicked = true } }
  globalThis.document = { querySelectorAll: (s) => (s === 'button' ? [fakeButton] : []) }
  t.after(() => { delete globalThis.document })
  const page = {
    waitForFunction: async () => { waits++; if (waits === 1) throw new Error('timeout: no rows yet') },
    evaluate: async (fn) => fn(SELECTORS.threadRow),
  }
  await local._ensureThreadRows(page)
  assert.equal(clicked, true)
  assert.equal(waits, 2)
})

test('_museCapSync direct read surfaces approval text', async (t) => {
  const el = { innerText: 'hello', textContent: 'hello' }
  globalThis.window = {}
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible' })
  globalThis.document = {
    querySelectorAll: (s) => (s === SELECTORS.assistant ? [el] : []),
    querySelector: (s) => {
      if (s === SELECTORS.approvalStack) return { innerText: 'Muse wants to send an email', textContent: '', getClientRects: () => [{}] }
      return null
    },
    body: { isConnected: true },
  }
  globalThis.MutationObserver = class { observe() {} disconnect() {} }
  t.after(() => { delete globalThis.window; delete globalThis.document; delete globalThis.MutationObserver; delete globalThis.getComputedStyle })
  const snap = _museCapSync({ sel: SELECTORS, before: 0, install: false })
  assert.equal(snap.approval, true)
  assert.match(snap.approvalText, /send an email/)
})

test('remote attachment over the size cap is rejected by content-length before reading body', async (t) => {
  const local = new MuseDriver()
  t.mock.method(globalThis, 'fetch', async () => new Response('x', { status: 200, headers: { 'content-length': String(60 * 1024 * 1024) } }))
  await assert.rejects(() => local._toFilePayloads([{ url: 'https://files.example/big.bin' }]), /too large/)
})

test('_waitAttachmentsNamed waits for names via waitForFunction when available', async (t) => {
  const local = new MuseDriver()
  let calls = 0
  const page = { waitForFunction: async (fn, arg) => { calls++; assert.equal(arg.sel, SELECTORS.composerRoot); assert.deepEqual(arg.names, ['a.txt']) } }
  await local._waitAttachmentsNamed(page, ['C:\\tmp\\a.txt'], 800)
  assert.equal(calls, 1)
})

test('_waitBaseline waits for the rendered count to hold steady (cold-load guard)', async (t) => {
  t.mock.method(globalThis, 'setTimeout', (fn) => { fn(); return 0 })
  const stats = () => ({ ticks: 0, evaluateCalls: 0, observerTicks: 0, fallbackTicks: 0 })
  const page = { evaluate: async () => ({}) } // presence switches _waitBaseline to the snapshot path

  const growing = new MuseDriver()
  const seq = [0, 3, 5, 5]
  let i = 0
  t.mock.method(growing, '_capSync', async () => ({ count: seq[Math.min(i++, seq.length - 1)] }))
  assert.equal(await growing._waitBaseline(page, stats()), 5)

  const empty = new MuseDriver()
  t.mock.method(empty, '_capSync', async () => ({ count: 0 }))
  assert.equal(await empty._waitBaseline(page, stats(), { allowZero: true }), 0)
})

test('resolveShimToken: env wins, file generates once and persists', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-token-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  assert.equal(resolveShimToken({ MUSE_SHIM_TOKEN: 'env-token-value-0123456789012' }), 'env-token-value-0123456789012')
  assert.equal(resolveShimToken({}), '')
  const file = path.join(dir, 'shim-token')
  const first = resolveShimToken({ MUSE_SHIM_TOKEN_FILE: file })
  assert.equal(first.length, 64)
  assert.equal(resolveShimToken({ MUSE_SHIM_TOKEN_FILE: file }), first)
  const autoDir = path.join(dir, 'profile')
  const auto = resolveShimToken({ MUSE_SHIM_TOKEN_FILE: 'auto', MUSE_PROFILE_DIR: autoDir })
  assert.equal(auto.length, 64)
  assert.equal(fs.readFileSync(path.join(dir, 'shim-token'), 'utf8').trim(), auto)
})

test('MUSE_DEFAULT_CHAT fills target only when none explicit and not newThread', async (t) => {
  const local = new MuseDriver()
  const prev = process.env.MUSE_DEFAULT_CHAT
  process.env.MUSE_DEFAULT_CHAT = 'OpenCode bridge'
  t.after(() => { if (prev === undefined) delete process.env.MUSE_DEFAULT_CHAT; else process.env.MUSE_DEFAULT_CHAT = prev })
  let seen
  t.mock.method(local, '_executeChat', async (_prompt, opts) => { seen = opts; return { reply: 'x' } })
  await local.chat('hi')
  assert.equal(seen.chat, 'OpenCode bridge')
  await local.chat('hi', { chat: 'explicit' })
  assert.equal(seen.chat, 'explicit')
  await local.chat('hi', { newThread: true })
  assert.equal(seen.chat, undefined)
})

test('long-stable text escapes the settle wait while Stop stays visible (legacy path)', async (t) => {
  const raw = 'LONGSTABLE-1'
  let assistantCalls = 0
  const page = {
    url: () => 'https://muse.ai/',
    keyboard: { press: async () => {}, insertText: async () => {}, type: async () => {} },
    locator: (selector) => {
      if (selector === SELECTORS.assistant) {
        return {
          count: async () => (assistantCalls++ === 0 ? 0 : 1),
          last: () => ({ innerText: async () => raw }),
          evaluateAll: async (fn, start) => fn([{ innerText: raw }], start),
        }
      }
      if (selector === SELECTORS.editor) return { first: () => ({ click: async () => {} }) }
      if (selector === SELECTORS.stopButton) return { count: async () => 1 }
      return { count: async () => 0 }
    },
  }
  t.mock.method(driver, 'requirePage', async () => page)
  t.mock.method(driver, 'gotoApp', async () => {})
  t.mock.method(driver, 'waitForComposer', async () => {})
  t.mock.method(driver, 'composerText', async () => '')
  t.mock.method(globalThis, 'setTimeout', (fn) => { fn(); return 0 })
  let clock = 0
  t.mock.method(Date, 'now', () => clock += 500)
  const result = await driver.chat('test prompt')
  assert.equal(result.reply, 'LONGSTABLE-1')
  assert.equal(result.settledWhileStreaming, true)
  assert.equal(!!result.timedOut, false)
})

test('_museCapSync anchors the reply to the bubble after our user message', async (t) => {
  const msg = (role, text) => ({ innerText: text, textContent: text, getAttribute: () => role, getClientRects: () => [{}] })
  const msgs = [msg('assistant', 'OLD-REPLY'), msg('user', 'our prompt'), msg('assistant', 'NEW-REPLY')]
  globalThis.window = {}
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible' })
  globalThis.document = {
    body: { isConnected: true },
    querySelector: () => null,
    querySelectorAll: (s) => (s === SELECTORS.message ? msgs : s === SELECTORS.assistant ? msgs.filter((m) => m.getAttribute('data-message-role') === 'assistant') : []),
  }
  globalThis.MutationObserver = class { observe() {} disconnect() {} }
  t.after(() => { delete globalThis.window; delete globalThis.document; delete globalThis.MutationObserver; delete globalThis.getComputedStyle })
  const snap = _museCapSync({ sel: SELECTORS, before: 0, install: false })
  assert.equal(snap.anchoredIndex, 1)
  assert.equal(snap.anchoredText, 'NEW-REPLY')
})

test('second shim on same port degrades without crashing the process', async (t) => {
  const first = startShim({ port: 0, env: { MUSE_SHIM_TOKEN: TOKEN } })
  t.after(() => first.close())
  await new Promise((resolve) => first.once('listening', resolve))
  const port = first.address().port
  const second = startShim({ port, env: { MUSE_SHIM_TOKEN: TOKEN } })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(second.listening, false)
  assert.equal(first.listening, true)
})
