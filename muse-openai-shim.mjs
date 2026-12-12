#!/usr/bin/env node
/**
 * muse-openai-shim.mjs
 * ------------------------------------------------------------------
 * OpenAI-compatible HTTP shim over the Muse browser driver.
 *
 *   GET  /v1/models              -> model list
 *   POST /v1/chat/completions    -> OpenAI chat completions (stream + non-stream)
 *   GET  /health                 -> browser/login state
 *
 * Why a shim: Muse has no OpenAI-compatible API (encrypted Noise WebSocket),
 * so we translate OpenAI requests into a prompt sent via muse-driver, then
 * translate the reply back into OpenAI JSON / SSE.
 *
 * Patterns (SSE chunk shape, /v1 error objects, stream headers) mirror
 * Chat2API's deepseek-stream.ts + routes/chat.ts.
 *
 * Streaming is real: chatStream() reports incremental DOM text, which we
 * re-emit as OpenAI deltas (first token appears when Muse starts answering).
 *
 * Prompt-injected tool calling (experimental): if `tools` are supplied, their
 * schemas are embedded in the prompt and Muse is asked to answer with either
 * normal text or {"tool_calls":[{"name","arguments"}]}; the latter is parsed
 * into OpenAI tool_calls.
 * ------------------------------------------------------------------
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { driver, redactError, resolveProfileDir } from './muse-driver.mjs'

const { version: VERSION } = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

const PORT = Number(process.env.MUSE_SHIM_PORT || 8787)
const HOST = process.env.MUSE_SHIM_HOST || '127.0.0.1'
const DEFAULT_TIMEOUT_MS = Number(process.env.MUSE_SHIM_TIMEOUT_MS || 240000)
const MODEL_IDS = (process.env.MUSE_SHIM_MODELS || 'muse-spark-1.3,muse-spark-1.3-contributor,muse')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)

const log = (...a) => console.error('[muse-shim]', ...a)

// Token resolution for the HTTP shim, shared by server and CLI:
//   1. MUSE_SHIM_TOKEN env (explicit)
//   2. MUSE_SHIM_TOKEN_FILE: explicit path, or "auto" -> shim-token beside
//      the Chrome profile dir. Read if present, generated (32 random bytes,
//      hex) and persisted if missing — one secret for MCP+provider+CLI.
//   3. '' (callers fail closed / stay MCP-only)
export function resolveShimToken(env = process.env) {
  if (env.MUSE_SHIM_TOKEN) return env.MUSE_SHIM_TOKEN
  const spec = (env.MUSE_SHIM_TOKEN_FILE || '').trim()
  if (!spec) return ''
  const file = spec === 'auto'
    ? path.join(path.dirname(resolveProfileDir({ env })), 'shim-token')
    : path.resolve(spec)
  try {
    const existing = fs.readFileSync(file, 'utf8').trim()
    if (existing) return existing
  } catch { /* generate below */ }
  const token = randomBytes(32).toString('hex')
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, token + '\n', { mode: 0o600 })
  } catch (err) {
    log('WARNING: could not persist shim token file:', redactError(err))
  }
  return token
}
const rid = () => `chatcmpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
const now = () => Math.floor(Date.now() / 1000)
const approxTokens = (s) => Math.max(1, Math.ceil((s || '').length / 4))

// ---------------------------------------------------------------- prompt build

function textOf(content) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : p && (p.text ?? p.content ?? '')))
      .filter(Boolean)
      .join('\n')
  }
  return String(content)
}

function buildPrompt(body) {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const system = messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => textOf(m.content)).filter(Boolean).join('\n\n')

  // Send the latest user (or tool-result) message as a plain message. Roleplay-style
  // role markers ("### USER"/"### ASSISTANT") make Muse push back with "that's a fake
  // transcript", and Muse already keeps its own conversation thread.
  let userText = ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'user' || m.role === 'tool') { userText = textOf(m.content); break }
  }

  const parts = []
  if (system) parts.push(system)

  const tools = Array.isArray(body.tools) ? body.tools : []
  if (tools.length && body.tool_choice !== 'none') {
    const schemas = tools.map((t) => t.function || t).map((f) => ({
      name: f.name,
      description: f.description,
      parameters: f.parameters,
    }))
    parts.push(
      [
        'If the request needs a tool, reply with ONLY this JSON and nothing else:',
        '{"tool_calls":[{"name":"<tool name>","arguments":{ ... }}]}',
        'You are only DECIDING whether a tool call should be made — do NOT perform the action,',
        'do NOT browse, do NOT invent results. Otherwise reply normally. Tool schemas:',
        JSON.stringify(schemas),
      ].join('\n'),
    )
  }

  if (userText) parts.push(userText)
  return parts.join('\n\n').trim()
}

function parseToolCalls(text) {
  if (!text) return null
  const trimmed = text.trim()
  // Accept a bare JSON object or one inside a ```json fence.
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = (fenced ? fenced[1] : trimmed).trim()
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) return null
  let obj
  try { obj = JSON.parse(candidate) } catch { return null }
  const calls = obj && (obj.tool_calls || obj.toolCalls)
  if (!Array.isArray(calls) || !calls.length) return null
  return calls
    .map((c, i) => {
      const name = c.name || c?.function?.name
      if (!name) return null
      const args = c.arguments ?? c?.function?.arguments ?? {}
      return {
        id: `call_${Date.now().toString(36)}${i}`,
        type: 'function',
        function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
      }
    })
    .filter(Boolean)
}

// Collect attachments from an OpenAI-style request:
//   - body.files: ["C:\\img.png", "https://.../v.mp4", { url } | { path } | { buffer, name, mimeType }]
//   - message.content parts: { type: "image_url", image_url: { url } } | { type: "input_image", image_url }
//   - message.content parts: { type: "file", file: { file_url | file_data, filename, mime_type } }
function collectFiles(body) {
  const out = []
  if (Array.isArray(body.files)) for (const f of body.files) if (f) out.push(f)
  const messages = Array.isArray(body.messages) ? body.messages : []
  // Thread history is already in Muse. Reattaching files from earlier turns is
  // not equivalent to OpenAI history replay and can send stale/private files.
  const latest = messages.slice().reverse().find((m) => m.role === 'user' || m.role === 'tool')
  for (const m of latest ? [latest] : []) {
    if (!Array.isArray(m.content)) continue
    for (const part of m.content) {
      if (!part || typeof part === 'string') continue
      const t = part.type
      if ((t === 'image_url' || t === 'input_image') && part.image_url) {
        out.push({ url: typeof part.image_url === 'string' ? part.image_url : part.image_url.url })
      } else if (t === 'file' && part.file) {
        const f = part.file
        if (f.file_url) out.push({ url: f.file_url })
        else if (f.file_data) {
          const d = String(f.file_data)
          if (/^data:/i.test(d)) out.push({ url: d })
          else out.push({ buffer: d, name: f.filename || 'file', mimeType: f.mime_type || 'application/octet-stream' })
        }
      }
    }
  }
  return out
}

// ---------------------------------------------------------------- responses

const sseHeaders = (res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
}
const chunk = (id, model, created, delta, finish = null) =>
  `data: ${JSON.stringify({
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`

function sendError(res, status, message, type = 'invalid_request_error', code = null, param = null) {
  const body = JSON.stringify({ error: { message: redactError(message), type, param, code } })
  if (res.headersSent) {
    try { res.end(`event: error\ndata: ${body}\n\n`) } catch {}
    return
  }
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(body)
}

function terminalError(r) {
  if (r.needsApproval) return Object.assign(new Error(`Muse requires human approval in the browser; the reply is incomplete${r.approvalText ? `: ${String(r.approvalText).slice(0, 200)}` : ''}`), { statusCode: 409, code: 'approval_required' })
  if (r.timedOut) return Object.assign(new Error('Muse reply timed out; retry only with the same idempotency key to avoid duplicate sends'), { statusCode: 504, code: 'muse_timeout' })
  if (r.error) return Object.assign(new Error(`Muse error: ${redactError(r.error)}`), { statusCode: 502, code: 'muse_error' })
  return null
}

function usageFor(r, prompt) {
  if (r.usage) return r.usage
  const prompt_tokens = approxTokens(prompt), completion_tokens = approxTokens(r.reply)
  return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens }
}

// ---------------------------------------------------------------- handler

async function handleChat(req, res, body, allowPromptTools) {
  if (!body || typeof body !== 'object') return sendError(res, 400, 'Invalid request body')
  if (!body.model) return sendError(res, 400, 'Missing required field: model', 'invalid_request_error', null, 'model')
  if (!Array.isArray(body.messages) || !body.messages.length) {
    return sendError(res, 400, 'Missing required field: messages', 'invalid_request_error', null, 'messages')
  }

  const model = String(body.model)
  if (!MODEL_IDS.includes(model)) return sendError(res, 404, 'Unknown model alias', 'invalid_request_error', 'model_not_found', 'model')
  if (body.messages.some((m) => !m || typeof m !== 'object')) return sendError(res, 400, 'Invalid messages')
  const id = rid()
  const created = now()
  const timeoutMs = req.headers['x-muse-timeout-ms'] === undefined ? DEFAULT_TIMEOUT_MS : Number(req.headers['x-muse-timeout-ms'])
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 1800000) return sendError(res, 400, 'x-muse-timeout-ms must be between 1 and 1800000')
  // Default: continue the current Muse thread; only the latest turn is sent.
  // Send header `x-muse-thread: new` to start a fresh thread instead.
  const newThread = req.headers['x-muse-thread'] === 'new'
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0 && body.tool_choice !== 'none'
  if (hasTools && !allowPromptTools) log('tools ignored: prompt injection is disabled (MUSE_ALLOW_PROMPT_TOOLS=1 to opt in)')
  const prompt = buildPrompt(allowPromptTools ? body : { ...body, tools: [] })
  const wantTools = hasTools && allowPromptTools
  const stream = body.stream === true
  const files = collectFiles(body)
  let chat = req.headers['x-muse-chat'] !== undefined ? req.headers['x-muse-chat'] : body.chat
  if (chat !== undefined && chat !== null && typeof chat !== 'string' && (typeof chat !== 'number' || !Number.isInteger(chat) || chat < 0)) return sendError(res, 400, 'chat must be a title, thread URL, id or non-negative integer index')
  if (typeof chat === 'string') {
    const s = chat.trim()
    if (!s) chat = undefined
    else if (/^\d+$/.test(s)) chat = Number(s)
  }

  if (!prompt && !files.length) return sendError(res, 400, 'prompt is empty')
  const operationId = req.headers['idempotency-key']
  if (operationId !== undefined && (typeof operationId !== 'string' || !operationId.trim() || operationId.length > 256)) {
    return sendError(res, 400, 'Invalid Idempotency-Key', 'invalid_request_error', 'invalid_idempotency_key')
  }
  log(`chat model=${model} stream=${stream} tools=${wantTools} files=${files.length} targetChars=${chat === undefined ? 0 : String(chat).length} promptChars=${prompt.length}`)

  try {
    let finishReason = 'stop'
    if (stream) {
      let closed = false
      res.on('close', () => { closed = true })
      const write = (s) => { if (!closed) { try { res.write(s) } catch { closed = true } } }
      const onReady = () => {
        if (closed || res.headersSent) return
        sseHeaders(res)
        write(chunk(id, model, created, { role: 'assistant', content: '' }))
      }
      let r

      if (wantTools) {
        // Buffer so we can decide tool_calls vs content before emitting.
        r = await driver.chat(prompt, { timeoutMs, newThread, files, chat, model, operationId, onReady })
        const failure = terminalError(r)
        if (failure) throw failure
        onReady()
        const calls = parseToolCalls(r.reply)
        if (calls && calls.length) {
          const deltas = calls.map((c, i) => ({
            index: i, id: c.id, type: 'function',
            function: { name: c.function.name, arguments: c.function.arguments },
          }))
          write(chunk(id, model, created, { tool_calls: deltas }))
          finishReason = 'tool_calls'
        } else {
          const s = r.reply || ''
          for (let i = 0; i < s.length; i += 60) write(chunk(id, model, created, { content: s.slice(i, i + 60) }))
        }
      } else {
        let emitted = ''
        r = await driver.chatStream(prompt, {
          timeoutMs, newThread, files, chat, model, operationId, onReady,
          onDelta: (full) => {
            if (!full.startsWith(emitted)) return // Never duplicate a rewritten draft.
            const next = full.slice(emitted.length)
            emitted = full
            if (next) write(chunk(id, model, created, { content: next }))
          },
        })
        const failure = terminalError(r)
        if (failure) throw failure
        onReady()
        if (r.reply && r.reply.startsWith(emitted) && r.reply !== emitted) write(chunk(id, model, created, { content: r.reply.slice(emitted.length) }))
      }

      write(chunk(id, model, created, {}, finishReason))
      if (body.stream_options && body.stream_options.include_usage) {
        write(`data: ${JSON.stringify({
          id, object: 'chat.completion.chunk', created, model, choices: [],
          usage: usageFor(r, prompt),
        })}\n\n`)
      }
      write('data: [DONE]\n\n')
      res.end()
      return
    }

    // Non-streaming
    const r = await driver.chat(prompt, { timeoutMs, newThread, files, chat, model, operationId })
    const failure = terminalError(r)
    if (failure) throw failure
    const calls = wantTools ? parseToolCalls(r.reply) : null

    const message = calls && calls.length
      ? { role: 'assistant', content: null, tool_calls: calls }
      : { role: 'assistant', content: r.reply || '' }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message, finish_reason: calls && calls.length ? 'tool_calls' : 'stop' }],
      usage: usageFor(r, prompt),
    }))
  } catch (err) {
    log('error:', redactError(err))
    sendError(res, err.statusCode || 502, err.statusCode ? redactError(err) : `Muse error: ${redactError(err)}`, 'api_error', err.code || 'muse_error')
  }
}

// ---------------------------------------------------------------- server

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += Buffer.byteLength(c)
      if (size > limit) { reject(Object.assign(new Error('request body too large'), { statusCode: 413 })); return }
      chunks.push(Buffer.from(c))
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const isLoopback = (host) => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host.toLowerCase())
const allowedHostHeader = (host) => typeof host === 'string' && /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host)

export function startShim({ port = PORT, host = HOST, env = process.env } = {}) {
  const insecure = env.MUSE_SHIM_ALLOW_INSECURE === '1'
  const token = resolveShimToken(env)
  if ((!/^[\x21-\x7e]{32,1024}$/.test(token)) && !insecure) {
    throw new Error('Shim requires MUSE_SHIM_TOKEN (32–1024 printable non-space characters). Generate one with node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"; or use MUSE_SHIM_PORT=0 for MCP-only. MUSE_SHIM_ALLOW_INSECURE=1 is for local tests/dev only.')
  }
  if (!isLoopback(host) && !insecure) throw new Error('MUSE_SHIM_HOST must be loopback; remote binding requires explicit MUSE_SHIM_ALLOW_INSECURE=1')
  if (insecure) log('WARNING: MUSE_SHIM_ALLOW_INSECURE=1 bypasses token authentication and permits non-loopback binding; never use with private sessions on a shared network')
  const tokenDigest = createHash('sha256').update(token).digest()
  const origins = new Set((env.MUSE_SHIM_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const url = new URL(s)
    if (!['https:', 'http:'].includes(url.protocol) || url.origin !== s) throw new Error('MUSE_SHIM_ORIGINS must contain exact HTTP(S) origins, comma-separated (no path or trailing slash)')
    return s
  }))
  const server = http.createServer(async (req, res) => {
    const url = (req.url || '').split('?')[0]
    if (!allowedHostHeader(req.headers.host)) return sendError(res, 403, 'Host header must be loopback', 'permission_error', 'invalid_host')
    const origin = req.headers.origin
    if (origin !== undefined && !origins.has(origin)) return sendError(res, 403, 'Browser Origin is not allowed', 'permission_error', 'origin_not_allowed')
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
    }
    // Browser preflight carries no Bearer token. It returns only CORS metadata;
    // every actual route below, including /health and unknown paths, requires it.
    if (req.method === 'OPTIONS') {
      if (!origin) return sendError(res, 403, 'Preflight requires an allowed Origin')
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization,Content-Type,Idempotency-Key,X-Muse-Chat,X-Muse-Thread,X-Muse-Timeout-Ms',
      })
      return res.end()
    }
    const match = typeof req.headers.authorization === 'string' && req.headers.authorization.match(/^Bearer ([^\s]+)$/i)
    const suppliedDigest = createHash('sha256').update(match ? match[1] : '').digest()
    if (!insecure && !timingSafeEqual(tokenDigest, suppliedDigest)) {
      res.setHeader('WWW-Authenticate', 'Bearer')
      return sendError(res, 401, 'A valid Bearer token is required', 'authentication_error', 'invalid_api_key')
    }
    if (req.method === 'POST' && !/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) {
      return sendError(res, 415, 'POST requires Content-Type: application/json', 'invalid_request_error', 'unsupported_media_type')
    }

    try {
      if (req.method === 'GET' && (url === '/health' || url === '/')) {
        // Snapshot, not status(): /health must answer while a chat occupies
        // the serial queue, instead of waiting behind it for minutes.
        let st = { browserRunning: false, loggedIn: false }
        try { st = await driver.statusSnapshot() } catch {}
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ ok: true, service: 'muse-chat-mcp', version: VERSION,
          loggedIn: !!st.loggedIn, composerReady: !!st.composerReady, browserRunning: !!st.browserRunning }))
      }

      if (req.method === 'GET' && url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({
          object: 'list',
          data: MODEL_IDS.map((m) => ({ id: m, object: 'model', created: 0, owned_by: 'muse' })),
        }))
      }

      // Session reading (Muse chats): list chats, or read one chat (optionally opening it first).
      if (req.method === 'GET' && url === '/v1/muse/chats') {
        const params = new URL(req.url, 'http://localhost').searchParams
        const data = await driver.listChats(params.get('query') || undefined)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify(data))
      }

      if (req.method === 'GET' && url === '/v1/muse/chat') {
        const params = new URL(req.url, 'http://localhost').searchParams
        const target = params.get('target')
        const data = await driver.readChat(Number(params.get('max')) || 20, { chat: target && /^\d+$/.test(target) ? Number(target) : target })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify(data))
      }

      if (req.method === 'GET' && url === '/v1/muse/media') {
        const params = new URL(req.url, 'http://localhost').searchParams
        const target = params.get('target')
        const download = params.get('download') === '1' || params.get('download') === 'true'
        const data = await driver.chatMedia(target || undefined, { download, dir: params.get('dir') || undefined })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify(data))
      }

      if (req.method === 'POST' && url === '/v1/chat/completions') {
        const raw = await readBody(req)
        let body
        try { body = JSON.parse(raw || '{}') } catch { return sendError(res, 400, 'Invalid JSON body') }
        return handleChat(req, res, body, env.MUSE_ALLOW_PROMPT_TOOLS === '1')
      }

      sendError(res, 404, `Unknown route: ${req.method} ${url}`, 'invalid_request_error')
    } catch (err) {
      log('unhandled:', redactError(err))
      sendError(res, err.statusCode || 500, redactError(err), 'internal_error')
    }
  })

  // Bind failures (e.g. another OpenCode directory's MCP process already
  // holds the shim port) are async 'error' events, not throws: without a
  // handler they crash the whole MCP process. Degrade to MCP-only instead.
  server.once('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      log(`WARNING: HTTP shim disabled: port ${port} is already in use (another muse process owns it). MCP stdio remains available.`)
    } else {
      log('WARNING: HTTP shim disabled:', redactError(err))
    }
    if (process.argv.includes('--serve-only')) process.exitCode = 1
  })
  server.listen(port, host, () => {
    log(`OpenAI shim listening on http://${host}:${port}/v1  (models: ${MODEL_IDS.join(', ')})`)
  })
  return server
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain || process.argv.includes('--standalone')) {
  try { startShim() } catch (err) { log('fatal:', redactError(err)); process.exitCode = 1 }
}
