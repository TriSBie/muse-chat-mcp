#!/usr/bin/env node
/**
 * muse-server.mjs
 * ------------------------------------------------------------------
 * MCP (stdio) server exposing Meta Muse (muse.ai) as tools, by driving
 * the real logged-in Chrome via playwright-core. See muse-driver.mjs for
 * the protocol rationale (Muse chat = encrypted "noise" WebSocket).
 *
 * Tools:
 *   muse_status    - browser / login / composer state
 *   muse_login     - open muse.ai and wait for Meta sign-in to complete
 *   muse_new_chat  - start a fresh thread
 *   muse_chat      - send a prompt, wait for the reply, return text
 *   muse_read_last - read the latest assistant message
 *   muse_dump_dom  - diagnostics: transcript HTML + element counts
 *   muse_close     - close the browser
 *
 * Config (env):
 *   MUSE_PROFILE_DIR   dedicated Chrome profile (default: OS user data, legacy fallback)
 *   MUSE_URL           app URL (default https://muse.ai/)
 *   MUSE_HEADLESS=1    run headless (login must be done beforehand)
 *   MUSE_CHANNEL       chrome | msedge   (default chrome)
 * ------------------------------------------------------------------
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { driver, redactError, resolveProfileDir } from './muse-driver.mjs'
import { startShim } from './muse-openai-shim.mjs'

const log = (...a) => console.error('[muse-mcp]', ...a)
const asText = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] })
// OpenCode sends _meta["ai.opencode/sessionID"] on tools/call (direct and
// Code Mode). It is an opaque correlation id — used here only to remember
// which Muse thread each OpenCode session last touched, for diagnostics.
// Never an auth or routing key, and absent for non-OpenCode clients.
const sessionThreads = new Map()
const wrap = (fn) => async (args, extra) => {
  const sessionId = extra?._meta?.['ai.opencode/sessionID'] || null
  try {
    const result = await fn(args || {})
    if (sessionId && result && typeof result === 'object' && result.threadUrl) {
      if (sessionThreads.size >= 500) sessionThreads.delete(sessionThreads.keys().next().value)
      sessionThreads.set(sessionId, result.threadUrl)
    }
    return asText(result)
  } catch (err) {
    log(`tool error${sessionId ? ` session=${sessionId}` : ''}:`, redactError(err))
    return { isError: true, content: [{ type: 'text', text: `Muse error: ${redactError(err)}` }] }
  }
}

const TOOLSET = (process.env.MUSE_TOOLSET || 'full').toLowerCase()
const CORE_TOOLS = new Set(['muse_status', 'muse_chat', 'muse_read_last'])
const DEBUG_TIMINGS = process.env.MUSE_DEBUG_TIMINGS === '1'

// MCP-facing chat results must not pay for the reply twice: driver returns
// both `reply` and `messages[]` (the shim reads only `reply`), and carries
// timings/pollStats diagnostics the model does not need by default.
function mcpChatOut(r) {
  if (!r || typeof r !== 'object') return r
  const { messages: _messages, timings, pollStats, ...rest } = r
  return DEBUG_TIMINGS ? { ...rest, timings, pollStats } : rest
}

export function buildServer() {
  const server = new McpServer({
    name: 'muse',
    version: '0.2.2',
    instructions: [
      'Muse web bridge: one shared browser, actions are serialized — do not parallelize.',
      'Call muse_status first; if loggedIn=false, muse_login opens a headed Chrome window for the user to sign in.',
      'muse_chat sends exactly once per operation_id; retry only with the same operation_id on transport errors.',
      'needsApproval in a result means Muse is waiting for human approval in its own UI — the task is NOT done and nothing was auto-approved.',
    ].join('\n'),
  })
  const reg = (name, config, handler) => {
    if (TOOLSET === 'core' && !CORE_TOOLS.has(name)) return
    server.registerTool(name, config, handler)
  }

  reg(
    'muse_status',
    {
      title: 'Muse status',
      description: 'Report whether the Muse browser is running, whether you are logged in to muse.ai, and whether the chat composer is ready.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    // Keep identity/path fields out of model context (HTTP /health is slim too).
    wrap(async () => { const { viewerId: _v, profileDir: _p, ...rest } = await driver.status(); return rest }),
  )

  reg(
    'muse_login',
    {
      title: 'Muse login',
      description: 'Open muse.ai in the dedicated Chrome window and wait for Meta sign-in to complete. Use when muse_status reports loggedIn=false.',
      inputSchema: {
        timeout_sec: z.number().int().positive().max(900).optional().describe('How long to wait for login (default 300).'),
      },
    },
    wrap(async ({ timeout_sec }) => driver.login((timeout_sec || 300) * 1000)),
  )

  reg(
    'muse_new_chat',
    {
      title: 'Muse new chat',
      description: 'Start a fresh Muse thread (navigates to the home composer).',
      inputSchema: {},
    },
    wrap(async () => driver.newChat()),
  )

  reg(
    'muse_chat',
    {
      title: 'Chat with Muse',
      description: 'Send a prompt to Muse and return the assistant reply once streaming finishes. Uses your own logged-in session and token quota.',
      inputSchema: {
        prompt: z.string().optional().describe('The message to send. May be empty when attaching files.'),
        timeout_sec: z.number().int().positive().max(1800).optional().describe('Max seconds to wait for the reply (default 240).'),
        new_thread: z.boolean().optional().describe('Start a new thread before sending (default false = continue current thread).'),
        files: z.array(z.string()).max(20).optional().describe('Absolute paths or URLs of images/videos/files to attach to the message (max 20).'),
        chat: z.union([z.string(), z.number()]).optional().describe('Target chat by title, index, thread URL, or thread id (default: main chat).'),
        operation_id: z.string().min(1).max(256).optional().describe('Retry identifier: same id + request joins/replays for 5 minutes; changed request conflicts. No deduplication without it.'),
      },
    },
    wrap(async ({ prompt, timeout_sec, new_thread, files, chat, operation_id }) =>
      mcpChatOut(await driver.chat(prompt || '', { timeoutMs: (timeout_sec || 240) * 1000, newThread: !!new_thread, files, chat, operationId: operation_id })),
    ),
  )

  reg(
    'muse_read_last',
    {
      title: 'Read last Muse reply',
      description: 'Return the most recent assistant message from the current thread without sending anything.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    wrap(async () => mcpChatOut(await driver.readLast())),
  )

  reg(
    'muse_chats',
    {
      title: 'List Muse chats',
      description: 'List the chats in the Muse sidebar (Main chat, Channels, Side chats) with an active flag. Optionally filter by title.',
      inputSchema: {
        query: z.string().optional().describe('Optional case-insensitive title filter.'),
      },
      annotations: { readOnlyHint: true },
    },
    wrap(async ({ query }) => driver.listChats(query)),
  )

  reg(
    'muse_open_chat',
    {
      title: 'Open Muse chat',
      description: 'Open a specific Muse chat so later reads/sends target it (instead of the main chat).',
      inputSchema: {
        target: z.union([z.string(), z.number()]).describe('Chat title (substring), index from muse_chats, a thread URL, or a thread id.'),
      },
    },
    wrap(async ({ target }) => driver.openChat(target)),
  )

  reg(
    'muse_read_chat',
    {
      title: 'Read Muse chat',
      description: 'Return the messages of a chat (all roles) without sending anything. Optionally open a chat first.',
      inputSchema: {
        chat: z.union([z.string(), z.number()]).optional().describe('Optional chat to open first (title, index, URL, or id).'),
        max: z.number().int().positive().max(500).optional().describe('Max messages to return from the end (default 20; total text is also budgeted to ~12000 chars, newest first).'),
      },
      annotations: { readOnlyHint: true },
    },
    wrap(async ({ chat, max }) => driver.readChat(max || 20, { chat })),
  )

  reg(
    'muse_media',
    {
      title: 'Muse chat media',
      description: 'Extract image/video/attachment links from a chat (Muse replies with share links for generated media). Optionally download them.',
      inputSchema: {
        chat: z.union([z.string(), z.number()]).optional().describe('Chat to open first (title, index, URL, or id).'),
        download: z.boolean().optional().describe('Download the media to disk (default false).'),
        dir: z.string().optional().describe('Directory for downloads (default: downloads beside the Chrome profile dir).'),
      },
    },
    wrap(async ({ chat, download, dir }) => driver.chatMedia(chat, { download: !!download, dir })),
  )

  reg(
    'muse_dump_dom',
    {
      title: 'Dump Muse DOM',
      description: 'Diagnostics: element counts and transcript HTML. Use if selectors stop matching after a Muse update.',
      inputSchema: {
        max_chars: z.number().int().positive().max(200000).optional().describe('Truncate HTML to this many characters (default 4000).'),
      },
      annotations: { readOnlyHint: true },
    },
    wrap(async ({ max_chars }) => driver.dumpDom(max_chars || 4000)),
  )

  reg(
    'muse_close',
    {
      title: 'Close Muse browser',
      description: 'Close the dedicated Chrome window and release the profile.',
      inputSchema: {},
    },
    wrap(async () => driver.close()),
  )

  return server
}

function buildConfigSnippet() {
  const defChat = (process.env.MUSE_DEFAULT_CHAT || '').trim()
  const env = { MUSE_SHIM_PORT: '0' }
  if (defChat) env.MUSE_DEFAULT_CHAT = defChat
  return JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      servers: {
        muse: {
          type: 'local',
          protocol: 'legacy',
          codemode: true,
          command: ['npx', '-y', '-p', 'muse-chat-mcp', 'muse-mcp'],
          environment: env,
          timeout: { startup: 30000, catalog: 30000, execution: 1800000 },
        },
      },
    },
    permissions: [
      { action: 'muse_*', resource: '*', effect: 'ask' },
      { action: 'muse_muse_status', resource: '*', effect: 'allow' },
      { action: 'muse_muse_read_last', resource: '*', effect: 'allow' },
      { action: 'muse_muse_dump_dom', resource: '*', effect: 'deny' },
    ],
  }, null, 2)
}

async function doctor() {
  const lines = []
  let fails = 0
  const pass = (name, detail) => lines.push(`[PASS] ${name}${detail ? `: ${detail}` : ''}`)
  const warn = (name, detail) => lines.push(`[WARN] ${name}${detail ? `: ${detail}` : ''}`)
  const fail = (name, detail) => { fails++; lines.push(`[FAIL] ${name}${detail ? `: ${detail}` : ''}`) }

  const nodeMajor = Number(process.versions.node.split('.')[0])
  if (nodeMajor >= 18) pass('Node version', process.versions.node)
  else fail('Node version', `${process.versions.node} — need >= 18`)

  const profileDir = resolveProfileDir()
  if (fs.existsSync(profileDir)) pass('Chrome profile dir', profileDir)
  else {
    try { fs.mkdirSync(path.dirname(profileDir), { recursive: true }); fs.accessSync(path.dirname(profileDir), fs.constants.W_OK); warn('Chrome profile dir', `${profileDir} (not created yet; will be created at first login)`) }
    catch { fail('Chrome profile dir', `${profileDir} (parent not writable)`) }
  }

  // Browser launchability (headless probe, does not touch the real profile).
  if (process.env.MUSE_CDP) {
    warn('Browser channel', 'MUSE_CDP set — attach mode, launch probe skipped')
  } else {
    try {
      const { chromium } = await import('playwright-core')
      const b = await chromium.launch({ channel: process.env.MUSE_CHANNEL || 'chrome', headless: true, timeout: 20000 })
      await b.close()
      pass('Browser launch', `${process.env.MUSE_CHANNEL || 'chrome'} headless probe ok`)
    } catch (e) {
      fail('Browser launch', redactError(e))
    }
  }

  if (process.env.MUSE_HEADLESS === '1') {
    try {
      const st = await driver.status()
      if (st.loggedIn) pass('Muse login', 'logged in (from profile)')
      else warn('Muse login', 'not logged in — run muse_login headed once')
    } catch (e) {
      warn('Muse login', `check skipped: ${redactError(e)} (profile may be locked by a running instance)`)
    }
  } else {
    warn('Muse login', 'skipped in headed mode — use muse_status/muse_login inside OpenCode (a closed browser reports loggedIn=false even with a saved session)')
  }

  const shimPort = process.env.MUSE_SHIM_PORT === undefined ? 8787 : Number(process.env.MUSE_SHIM_PORT)
  const hasEnvToken = !!process.env.MUSE_SHIM_TOKEN
  const tokenFileSpec = (process.env.MUSE_SHIM_TOKEN_FILE || '').trim()
  if (shimPort === 0) pass('Shim token', 'shim disabled (MCP-only), no token needed')
  else if (hasEnvToken) pass('Shim token', 'present via MUSE_SHIM_TOKEN')
  else if (tokenFileSpec) {
    const file = tokenFileSpec === 'auto' ? path.join(path.dirname(profileDir), 'shim-token') : path.resolve(tokenFileSpec)
    if (fs.existsSync(file)) pass('Shim token', `present via token file ${file}`)
    else warn('Shim token', `token file ${file} will be generated at first shim start`)
  } else fail('Shim token', 'missing — set MUSE_SHIM_TOKEN or MUSE_SHIM_TOKEN_FILE=auto before using the provider/CLI')

  if (process.env.MUSE_DEFAULT_CHAT) pass('Default Muse chat', 'configured')
  else warn('Default Muse chat', 'unset — chat goes to the main thread; set MUSE_DEFAULT_CHAT to a dedicated side chat title/URL')

  if (shimPort > 0) {
    const portState = await new Promise((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port: shimPort, timeout: 400 })
      sock.once('connect', () => { sock.destroy(); resolve('in-use') })
      sock.once('timeout', () => { sock.destroy(); resolve('unknown') })
      sock.once('error', () => resolve('free'))
    })
    if (portState === 'free') pass('Shim port', `${shimPort} free`)
    else if (portState === 'in-use') pass('Shim port', `${shimPort} already serving (existing shim)`)
    else warn('Shim port', `${shimPort} state unknown (timeout)`)
  }

  console.log(lines.join('\n'))
  console.log(`doctor: ${fails === 0 ? 'no failures' : `${fails} failure(s)`}`)
  process.exitCode = fails ? 1 : 0
}

async function main() {
  const args = process.argv.slice(2)

  if (args.includes('--doctor')) {
    await doctor()
    return
  }

  if (args.includes('--print-config')) {
    console.log(buildConfigSnippet())
    return
  }

  const writeArg = args.find((a) => a.startsWith('--write-config='))
  if (writeArg) {
    const target = path.resolve(writeArg.slice('--write-config='.length))
    if (fs.existsSync(target)) {
      console.error(`Refusing to overwrite existing file: ${target}\nMerge this snippet manually:\n${buildConfigSnippet()}`)
      process.exitCode = 2
      return
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, buildConfigSnippet() + '\n')
    console.log(`Wrote OpenCode config snippet to ${target}`)
    return
  }

  if (args.includes('--self-test')) {
    await driver.launch()
    const st = await driver.status()
    log('self-test status:', JSON.stringify({ browserRunning: st.browserRunning, loggedIn: st.loggedIn, composerReady: st.composerReady, headless: st.headless }))
    await driver.close()
    process.exit(0)
  }

  if (args.includes('--dump-dom')) {
    const d = await driver.dumpDom(4000)
    console.error(JSON.stringify({ url: d.url, counts: d.counts, hasApproval: d.hasApproval }, null, 2))
    await driver.close()
    process.exit(0)
  }

  // Optional OpenAI-compatible HTTP shim, sharing this same driver/browser.
  // Default port 8787; disable with MUSE_SHIM_PORT=0.
  const shimPort = process.env.MUSE_SHIM_PORT === undefined ? 8787 : Number(process.env.MUSE_SHIM_PORT)
  const startShimIfEnabled = () => {
    if (shimPort > 0) {
      try { return startShim({ port: shimPort }) } catch (err) {
        if (args.includes('--serve-only')) throw err
        log(`WARNING: HTTP shim disabled: ${redactError(err)} MCP remains available on stdio.`)
      }
    } else if (args.includes('--serve-only')) throw new Error('--serve-only requires MUSE_SHIM_PORT between 1 and 65535')
  }

  const shutdown = async () => {
    await driver.close().catch(() => {})
    process.exit(0)
  }
  // Both modes own a browser: signal handlers must be registered before the
  // serve-only branch returns, or a killed shim orphans its Chrome and locks
  // the profile for the next launch.
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  if (args.includes('--serve-only')) {
    startShimIfEnabled()
    return // keep the process alive on the HTTP listener only
  }

  const server = buildServer()
  const transport = new StdioServerTransport()
  await server.connect(transport)
  log('muse MCP server ready on stdio')
  startShimIfEnabled()

  process.stdin.on('close', shutdown)
}

main().catch((err) => {
  log('fatal:', redactError(err))
  process.exit(1)
})
