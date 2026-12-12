/**
 * muse-driver.mjs
 * ------------------------------------------------------------------
 * Browser driver for Meta Muse (https://muse.ai) — the "Hatch" agent VM.
 *
 * WHY THIS EXISTS
 *   Muse chat is NOT a REST/SSE API. It is an RPC gateway over an
 *   *encrypted* WebSocket ("noise" transport: X25519 + HKDF + AES-GCM),
 *   with Ed25519-signed auth_token/notary_token in the WS URL. See
 *   https://hatch.metaaivm.com/v1/noise and methods like chat.stream.
 *
 *   Rather than reimplementing the Noise handshake (phase 2), this driver
 *   drives the REAL client in a real Chrome so the app performs all crypto
 *   itself. It then reads the rendered assistant reply from the DOM.
 *
 * SELECTORS (harvested from the captured client JS / HAR)
 *   composer root : [data-hatch-composer-root]
 *   editor        : [data-lexical-editor="true"]   (Lexical contenteditable)
 *   send          : Enter key (analytics event "composer_enter_key")
 *   streaming     : [data-testid="hatch-composer-stop-button"]
 *   messages      : [data-message-item] (data-message-role = user|assistant)
 *   error         : [data-testid="assistant-response-error-notice"]
 *   auth check    : POST /api/auth/check  -> { ok, viewer_id, access_token }
 * ------------------------------------------------------------------
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export const SELECTORS = {
  composerRoot: '[data-hatch-composer-root]',
  editor: '[data-lexical-editor="true"], [data-hatch-composer-root] textarea, [data-hatch-composer-prehydration-input], [data-hatch-composer-root] [contenteditable="true"]',
  stopButton: '[data-testid="hatch-composer-stop-button"]',
  actionSlot: '[data-hatch-composer-action-slot]',
  fileInput: '[data-hatch-composer-root] input[type="file"]',
  attachButton: '[data-hatch-composer-root] button[aria-label="Attach file"]',
  message: '[data-message-item]',
  threadRow: '[data-testid="hatch-thread-row"]',
  assistant: '[data-message-item][data-message-role="assistant"]',
  user: '[data-message-item][data-message-role="user"]',
  errorNotice: '[data-testid="assistant-response-error-notice"]',
  approvalStack: '[data-hatch-composer-approval-stack]',
  loadMoreSentinel: '[data-testid="active-side-chat-load-more-sentinel"]',
}

const APP_URL = process.env.MUSE_URL || 'https://muse.ai/'
export function resolveProfileDir({ env = process.env, platform = process.platform, home = os.homedir(), repoDir = __dirname } = {}) {
  if (env.MUSE_PROFILE_DIR) return path.resolve(env.MUSE_PROFILE_DIR)
  const legacy = path.join(repoDir, '.muse-profile')
  if (fs.existsSync(legacy) && fs.statSync(legacy).isDirectory()) return legacy
  const dataDir = platform === 'win32' ? (env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'))
    : (env.XDG_DATA_HOME || path.join(home, '.local', 'share'))
  return path.join(dataDir, 'muse-chat-mcp', 'profile')
}
const PROFILE_DIR = resolveProfileDir()
const HEADLESS = process.env.MUSE_HEADLESS === '1'
const CHANNEL = process.env.MUSE_CHANNEL || 'chrome'
const LAUNCH_TIMEOUT = Number(process.env.MUSE_LAUNCH_TIMEOUT_MS || 60000)
// Streaming: only surface text that has been stable this long, so we never emit
// a mid-generation "skeleton" that Muse later rewrites (which would duplicate in
// an append-only SSE stream).
const STREAM_QUIET_MS = Number(process.env.MUSE_STREAM_QUIET_MS || 600)
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const OPERATION_TTL_MS = 5 * 60 * 1000

// Do not expose signed URL queries (or URL credentials) through errors/logs.
export function redactError(value) {
  return String(value?.message || value).replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, (raw) => {
    try {
      const url = new URL(raw)
      url.username = ''; url.password = ''
      if (url.search) url.search = '?[REDACTED]'
      if (url.hash) url.hash = '#[REDACTED]'
      return url.href
    } catch { return '[REDACTED URL]' }
  })
}

const usageSuffix = /(?:^|[\r\n]+)[^\S\r\n]*(\d+(?:,\d{3})*(?:\.\d+)?[km]?)[^\S\r\n]+in[^\S\r\n]*\/[^\S\r\n]*(\d+(?:,\d{3})*(?:\.\d+)?[km]?)[^\S\r\n]+out$/i

export function parseUsage(text) {
  const match = String(text).trim().match(usageSuffix)
  if (!match) return undefined
  const tokens = (s) => Math.round(parseFloat(s.replace(/,/g, '')) * (/k$/i.test(s) ? 1000 : /m$/i.test(s) ? 1000000 : 1))
  const prompt_tokens = tokens(match[1]), completion_tokens = tokens(match[2])
  if (![prompt_tokens, completion_tokens, prompt_tokens + completion_tokens].every(Number.isSafeInteger)) return undefined
  return { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens }
}

// Muse appends token counts to assistant innerText; remove only a final, standalone line.
function stripUsageSuffix(text) {
  return text.trim().replace(usageSuffix, '').trimEnd()
}

// In-page capture snapshot (Tier 2): a MutationObserver keeps window.__museCap
// fresh as the transcript changes; the tick reads that snapshot in ONE evaluate
// instead of many locator round-trips. If the observer's root was replaced
// (React remount/navigation) or never installed, the same evaluate recomputes
// the snapshot directly from the DOM and reinstalls the observer.
// NOTE: this function is serialized by Playwright and runs in the page — it
// must stay self-contained (no references to Node-side helpers).
export function _museCapSync({ sel, before = 0, install = false, countOnly = false }) {
  // Reply identity anchor: the assistant bubble immediately following the
  // LAST user bubble in DOM order. Counts/baselines can be off while a long
  // transcript is still rendering on cold load (caught live: the previous
  // reply was captured instead of the new one); the anchor cannot drift
  // that way because our own user bubble only exists after dispatch.
  const anchorOf = (allMsgs, assistants) => {
    try {
      const ordByEl = new Map()
      let ord = -1
      for (const el of allMsgs) {
        if (el.getAttribute?.('data-message-role') === 'assistant') ordByEl.set(el, ++ord)
      }
      for (let i = allMsgs.length - 1; i >= 0; i--) {
        if (allMsgs[i].getAttribute?.('data-message-role') !== 'user') continue
        for (let j = i + 1; j < allMsgs.length; j++) {
          if (allMsgs[j].getAttribute?.('data-message-role') === 'assistant') {
            return { anchoredIndex: ordByEl.get(allMsgs[j]) ?? -1, anchoredText: allMsgs[j].innerText || allMsgs[j].textContent || '' }
          }
        }
        return { anchoredIndex: -1, anchoredText: null }
      }
    } catch { /* fall through */ }
    return { anchoredIndex: -1, anchoredText: null }
  }
  try {
    const rootOk = () => !!(window.__museCapRoot && window.__museCapRoot.isConnected)
    if (install || !window.__museCapObs || !rootOk()) {
      try { window.__museCapObs?.disconnect?.() } catch {}
      const root = document.querySelector('[data-hatch-chat-column="true"]') || document.querySelector('[role="log"]') || document.body
      if (root) {
        window.__museCapRoot = root
        const snap = () => {
          try {
            const a = [...document.querySelectorAll(sel.assistant)]
            const errEl = document.querySelector(sel.errorNotice)
            const apprEl = document.querySelector(sel.approvalStack)
            // Presence in the DOM is not enough: the stop/approval/error
            // elements can stay mounted while hidden. Count only visible
            // ones, or the settle loop waits for a signal that never comes.
            const vis = (el) => !!el && el.getClientRects().length > 0
              && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden'
            window.__museCap = {
              texts: a.map((e) => e.innerText || e.textContent || ''),
              count: a.length,
              stop: vis(document.querySelector(sel.stopButton)),
              error: vis(errEl) ? (errEl.innerText || errEl.textContent || 'assistant error') : null,
              approval: vis(apprEl),
              approvalText: vis(apprEl) ? ((apprEl.innerText || apprEl.textContent || '').trim().slice(0, 500) || null) : null,
              ...anchorOf([...document.querySelectorAll(sel.message)], a),
            }
          } catch {}
        }
        window.__museCapSnap = snap
        let t = null
        const obs = new MutationObserver(() => { clearTimeout(t); t = setTimeout(snap, 30) })
        obs.observe(root, { childList: true, subtree: true, characterData: true })
        window.__museCapObs = obs
        snap()
      }
    }
    const cap = window.__museCap
    if (cap && rootOk() && Array.isArray(cap.texts)) {
      return { stop: cap.stop ? 1 : 0, count: cap.count, texts: countOnly ? [] : cap.texts.slice(before), error: cap.error || null, approval: !!cap.approval, approvalText: cap.approvalText || null, anchoredIndex: cap.anchoredIndex ?? -1, anchoredText: countOnly ? null : (cap.anchoredText || null), observer: true }
    }
  } catch {}
  const assistants = [...document.querySelectorAll(sel.assistant)]
  const errEl = document.querySelector(sel.errorNotice)
  const apprEl = document.querySelector(sel.approvalStack)
  const vis = (el) => !!el && el.getClientRects().length > 0
    && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden'
  return {
    stop: vis(document.querySelector(sel.stopButton)) ? 1 : 0,
    count: assistants.length,
    texts: countOnly ? [] : assistants.slice(before).map((e) => e.innerText || e.textContent || ''),
    error: vis(errEl) ? (errEl.innerText || errEl.textContent || 'assistant error') : null,
    approval: vis(apprEl),
    approvalText: vis(apprEl) ? ((apprEl.innerText || apprEl.textContent || '').trim().slice(0, 500) || null) : null,
    ...anchorOf([...document.querySelectorAll(sel.message)], assistants),
    observer: false,
  }
}

// One-evaluate composer+stop read for the send-confirmation loop. Self-contained
// for the same reason as _museCapSync above.
function _museComposerTick(sel) {
  const ed = document.querySelector(sel.editor)
  let text = ''
  if (ed) text = typeof ed.value === 'string' ? ed.value : (ed.innerText || ed.textContent || '')
  const stopEl = document.querySelector(sel.stopButton)
  const stopVisible = !!stopEl && stopEl.getClientRects().length > 0
    && getComputedStyle(stopEl).display !== 'none' && getComputedStyle(stopEl).visibility !== 'hidden'
  return { text: text || '', stop: stopVisible ? 1 : 0 }
}

const stableJSON = (v) => JSON.stringify(v, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
  ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, value[k]])) : value)

export class MuseDriver {
  constructor({ appUrl = APP_URL } = {}) {
    this.appUrl = new URL(appUrl)
    if (this.appUrl.protocol !== 'https:' || this.appUrl.username || this.appUrl.password) throw new Error('MUSE_URL must be an HTTPS URL without credentials')
    if (this.appUrl.origin !== 'https://muse.ai') {
      console.error(`[muse-driver] WARNING: MUSE_URL origin is ${this.appUrl.origin}, not https://muse.ai — prompts will be typed into that origin. Only do this with an origin you trust.`)
    }
    this.ctx = null
    this.page = null
    this.browser = null
    this.lastError = null
    this._queue = Promise.resolve()
    this._operations = new Map()
    this._capPage = null
    this._statusCache = null
  }

  /** Serialize browser actions (one window = one action at a time). */
  _serial(fn) {
    const run = this._queue.then(fn, fn).catch((err) => {
      if (err instanceof Error) err.message = redactError(err)
      throw err
    })
    this._queue = run.then(() => {}, () => {})
    return run
  }

  isRunning() {
    return !!(this.ctx && this.page && !this.page.isClosed())
  }

  async launch() {
    if (this.isRunning()) return this.page
    const { chromium } = await import('playwright-core')

    const launchPersistent = () =>
      chromium.launchPersistentContext(PROFILE_DIR, {
        channel: CHANNEL,
        headless: HEADLESS,
        viewport: { width: 1366, height: 900 },
        acceptDownloads: false,
        ignoreDefaultArgs: ['--enable-automation'],
        args: [
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-blink-features=AutomationControlled',
          '--disable-features=Translate,OptimizationGuideModelDownloading',
        ],
      })
    const attachCDP = async (url) => {
      this.browser = await chromium.connectOverCDP(url)
      this.ctx = this.browser.contexts()[0] || (await this.browser.newContext())
    }

    const assertLoopbackCDP = (raw) => {
      let u
      try { u = new URL(raw) } catch { throw new Error('MUSE_CDP must be a valid loopback URL (e.g. http://127.0.0.1:9222)') }
      if (!['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) {
        throw new Error('Refusing non-loopback MUSE_CDP endpoint: a remote CDP port would hand this logged-in browser to whoever reaches it')
      }
      return u.href
    }

    if (process.env.MUSE_CDP) {
      // Escape hatch: attach to a Chrome you already started with
      //   chrome.exe --remote-debugging-port=9222
      // Reuses all your existing logins; the driver will not own the browser.
      const cdpUrl = assertLoopbackCDP(process.env.MUSE_CDP)
      try {
        await attachCDP(cdpUrl)
      } catch (e) {
        this.browser = null
        this.ctx = null
        this.ctx = await launchPersistent()
      }
    } else {
      try {
        this.ctx = await launchPersistent()
      } catch (e) {
        // The profile is probably locked by an already-running Chrome. We do
        // NOT silently attach to whatever happens to listen on 9222: that
        // could be a different browser/profile, and the driver would then
        // navigate and type into the wrong window. Opt in explicitly with
        // MUSE_CDP_FALLBACK=1 (and preferably a Chrome on this profile).
        const msg = String((e && e.message) || e)
        if (!/singleton|lock|profile|already running|browser is already/i.test(msg)) throw e
        if (process.env.MUSE_CDP_FALLBACK === '1') {
          console.error('[muse-driver] WARNING: profile locked; attaching to CDP at 127.0.0.1:9222 because MUSE_CDP_FALLBACK=1. This attaches to whatever browser listens there.')
          try {
            await attachCDP('http://127.0.0.1:9222')
          } catch {
            throw new Error(
              `Could not open the Muse Chrome profile (${PROFILE_DIR}): it is locked by ` +
                `another Chrome window, and no debugger is listening on 127.0.0.1:9222. ` +
                `Close the Chrome window using this profile, or restart it with ` +
                `--remote-debugging-port=9222 and set MUSE_CDP=http://127.0.0.1:9222.`,
            )
          }
        } else {
          throw new Error(
            `Could not open the Muse Chrome profile (${PROFILE_DIR}): it is locked by ` +
              `another Chrome window. Close the Chrome window using this profile, or ` +
              `start that Chrome with --remote-debugging-port=9222 and set MUSE_CDP=http://127.0.0.1:9222. ` +
              `(Set MUSE_CDP_FALLBACK=1 to attach to 127.0.0.1:9222 automatically.)`,
          )
        }
      }
    }

    this.ctx.on('close', () => {
      this.ctx = null
      this.page = null
      this.browser = null
    })
    const pages = this.ctx.pages()
    this.page = pages.find((p) => this._isAppOrigin(p.url())) || pages[0] || (await this.ctx.newPage())
    this.page.setDefaultTimeout(LAUNCH_TIMEOUT)
    await this.gotoApp()
    return this.page
  }

  // Navigate, then verify the FINAL origin (post-redirect). Sending is
  // already guarded before Enter; this closes the read paths (list/read/
  // media) against a lookalike page steered by a redirect after goto.
  async _gotoChecked(p, url) {
    await p.goto(url, { waitUntil: 'domcontentloaded', timeout: LAUNCH_TIMEOUT })
    if (!this._isAppOrigin(p.url())) {
      throw new Error('Refusing to continue: navigation landed outside the configured MUSE_URL origin')
    }
  }

  async gotoApp() {
    const p = await this.requirePage()
    if (!this._isAppOrigin(p.url())) {
      await this._gotoChecked(p, this.appUrl.href)
    }
    return p
  }

  _isAppOrigin(url) {
    try { return new URL(url).origin === this.appUrl.origin } catch { return false }
  }

  async requirePage() {
    if (!this.isRunning()) await this.launch()
    return this.page
  }

  /** Cookie-based auth probe performed from inside the page origin. */
  async checkAuth() {
    const p = await this.requirePage()
    try {
      const r = await p.evaluate(async () => {
        try {
          const res = await fetch('/api/auth/check', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
            credentials: 'same-origin',
          })
          const j = await res.json().catch(() => null)
          return { status: res.status, ok: !!(j && j.ok), viewerId: (j && j.viewer_id) || null }
        } catch (e) {
          return { status: 0, ok: false, error: 'Auth probe failed' }
        }
      })
      return r
    } catch (e) {
      return { status: 0, ok: false, error: redactError(e) }
    }
  }

  async hasComposer() {
    const p = await this.requirePage()
    try {
      await p.locator(SELECTORS.editor).first().waitFor({ state: 'visible', timeout: 8000 })
      return true
    } catch {
      return false
    }
  }

  async status() {
    return this._serial(() => this._status())
  }

  async _status() {
    const running = this.isRunning()
    const url = running ? this.page.url() : null
    if (!running) {
      this._statusCache = { browserRunning: false, url: null, loggedIn: false, composerReady: false, profileDir: PROFILE_DIR, headless: HEADLESS }
      return this._statusCache
    }
    const auth = await this.checkAuth()
    const composerReady = await this.hasComposer()
    this._statusCache = {
      browserRunning: true,
      url,
      loggedIn: auth.ok,
      viewerId: auth.viewerId || null,
      composerReady,
      profileDir: PROFILE_DIR,
      headless: HEADLESS,
    }
    return this._statusCache
  }

  // Queue-free snapshot for the HTTP /health endpoint: health must answer
  // even while a chat occupies the serial queue for minutes. Fields come
  // from the last full status()/successful chat, with liveness recomputed.
  async statusSnapshot() {
    if (!this.isRunning()) {
      return { browserRunning: false, url: null, loggedIn: false, composerReady: false, profileDir: PROFILE_DIR, headless: HEADLESS }
    }
    const c = this._statusCache
    if (c) return { ...c, browserRunning: true, url: this.page?.url() || c.url || null }
    return { browserRunning: true, url: this.page?.url() || null, loggedIn: false, composerReady: false, profileDir: PROFILE_DIR, headless: HEADLESS }
  }

  /** Open the app and, if needed, wait for the user to complete Meta login. */
  async login(timeoutMs = 300000) {
    return this._serial(() => this._login(timeoutMs))
  }

  async _login(timeoutMs) {
    await this.gotoApp()
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const auth = await this.checkAuth()
      if (auth.ok) {
        this._statusCache = { browserRunning: true, url: this.page?.url() || null, loggedIn: true, viewerId: auth.viewerId || null, composerReady: true, profileDir: PROFILE_DIR, headless: HEADLESS }
        return { loggedIn: true, viewerId: auth.viewerId || null }
      }
      await sleep(2000)
    }
    return { loggedIn: false, hint: 'Complete the Meta sign-in in the opened Chrome window, then call muse_login again or muse_status.' }
  }

  // Wait until the target thread is actually usable after a click/navigation:
  // composer present and not busy, and either the URL changed or messages are
  // present (same-thread reopen). Falls back to the old fixed sleep on pages
  // without waitForFunction (test fakes), and proceeds after its own timeout
  // rather than hanging — waitForComposer + origin checks still follow.
  async _waitThreadSettled(p, hrefBefore) {
    if (typeof p.waitForFunction === 'function') {
      try {
        await p.waitForFunction(({ href, sel }) => {
          const root = document.querySelector(sel.composerRoot)
          const ed = document.querySelector(sel.editor)
          const busy = root?.getAttribute('aria-busy') === 'true'
          const anyMsg = !!document.querySelector(sel.message)
          return !!ed && !busy && (location.href !== href || anyMsg)
        }, { href: hrefBefore, sel: SELECTORS }, { timeout: 4000 })
        return
      } catch { /* fall through to bounded legacy wait */ }
    }
    await sleep(1200)
  }

  async _newChat() {
    const p = await this.requirePage()
    await this.gotoApp()
    const hrefBefore = p.url()
    // Prefer the app's own "New side chat" control (reliable); fall back to the home composer.
    try {
      const btn = p.getByRole('button', { name: /new side chat/i })
      if (await btn.count()) {
        await btn.first().click({ timeout: 5000 })
        await this._waitThreadSettled(p, hrefBefore)
        await this.waitForComposer()
        return { ok: true, fresh: true, url: p.url() }
      }
    } catch { /* fall through */ }
    await this._gotoChecked(p, this.appUrl.href)
    await this.waitForComposer()
    return { ok: true, url: p.url() }
  }

  async newChat() {
    return this._serial(() => this._newChat())
  }

  /**
   * Normalize attachment entries into Playwright file payloads.
    * Accepts: "C:\\path\\img.png" | { path } | { url } (HTTPS only) |
   *          { name, mimeType, buffer } (Buffer or base64 string).
   */
  async _toFilePayloads(files) {
    const out = []
    for (const f of files || []) {
      if (!f) continue
      let e = f
      if (typeof e === 'string') e = /^[a-z][a-z\d+.-]*:/i.test(e) && !/^[a-z]:[\\/]/i.test(e) ? { url: e } : { path: e }

      if (e.buffer) {
        const buf = Buffer.isBuffer(e.buffer) ? e.buffer : Buffer.from(e.buffer, 'base64')
        if (buf.length > MAX_ATTACHMENT_BYTES) throw new Error(`Attachment too large (max ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB): ${e.name || 'buffer'}`)
        out.push({ name: e.name || 'file', mimeType: e.mimeType || 'application/octet-stream', buffer: buf })
        continue
      }
      if (e.url) {
        let url
        try { url = new URL(e.url) } catch { throw new Error('Attachment URL must be HTTPS; use path for local files') }
        if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Attachment URL must be HTTPS without credentials; use path for local files')
        // Check every redirect too: an HTTPS URL must not downgrade to HTTP.
        let res
        for (let redirects = 0; ; redirects++) {
          res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(30000) })
          if (![301, 302, 303, 307, 308].includes(res.status)) break
          await res.body?.cancel()
          if (redirects >= 5 || !res.headers.get('location')) throw new Error('Attachment redirect limit exceeded')
          url = new URL(res.headers.get('location'), url)
          if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Attachment redirect must remain HTTPS without credentials')
        }
        if (!res.ok) throw new Error(`Failed to fetch attachment: HTTP ${res.status}`)
        const declared = Number(res.headers.get('content-length'))
        if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES) throw new Error(`Attachment too large (max ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB): ${url.href}`)
        const buf = Buffer.from(await res.arrayBuffer())
        if (buf.length > MAX_ATTACHMENT_BYTES) throw new Error(`Attachment too large (max ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB): ${url.href}`)
        let name = e.name
        if (!name) { try { name = decodeURIComponent(new URL(e.url).pathname.split('/').pop()) || 'attachment' } catch { name = 'attachment' } }
        out.push({ name, mimeType: res.headers.get('content-type') || e.mimeType || 'application/octet-stream', buffer: buf })
        continue
      }
      if (e.path) {
        try {
          const st = fs.statSync(e.path)
          if (st.isFile() && st.size > MAX_ATTACHMENT_BYTES) throw new Error(`Attachment too large (max ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB): ${path.basename(e.path)}`)
        } catch (err) {
          if (String(err?.message || err).includes('Attachment too large')) throw err
          // Missing/unreadable paths keep the previous behaviour: Playwright's
          // setInputFiles surfaces the real error at attach time.
        }
        out.push(e.path)
      }
    }
    return out
  }

  /** Attach files/images/videos to the composer (no send). */
  async attachFiles(files) {
    return this._serial(() => this._attachFiles(files))
  }

  async _attachFiles(files) {
    const payloads = await this._toFilePayloads(files)
    if (!payloads.length) return { ok: true, count: 0 }
    const p = await this.requirePage()
    await this.gotoApp()
    await this.waitForComposer()
    await p.locator(SELECTORS.fileInput).first().setInputFiles(payloads)
    await this._waitAttachmentsNamed(p, payloads, 600)
    return { ok: true, count: payloads.length }
  }

  async waitForComposer(timeoutMs = 90000) {
    const p = await this.requirePage()
    await p.locator(SELECTORS.editor).first().waitFor({ state: 'visible', timeout: timeoutMs })
    // Wait until not busy (aria-busy on composer root). A single in-page
    // waitForFunction replaces the 250ms locator poll; the 15s budget and
    // the "give up quietly" behaviour are unchanged.
    const root = p.locator(SELECTORS.composerRoot).first()
    try {
      await root.waitFor({ state: 'visible', timeout: 10000 })
      if (typeof p.waitForFunction === 'function') {
        await p.waitForFunction((sel) => {
          const r = document.querySelector(sel)
          return !r || r.getAttribute('aria-busy') !== 'true'
        }, SELECTORS.composerRoot, { timeout: 15000 }).catch(() => {})
      } else {
        const start = Date.now()
        while (Date.now() - start < 15000) {
          const busy = await root.getAttribute('aria-busy')
          if (busy !== 'true') break
          await sleep(250)
        }
      }
    } catch {
      /* composer root optional */
    }
  }

  async composerText() {
    const p = await this.requirePage()
    try {
      const el = p.locator(SELECTORS.editor).first()
      const tag = await el.evaluate((e) => e.tagName)
      if (tag === 'TEXTAREA' || tag === 'INPUT') return await el.inputValue()
      return await el.innerText()
    } catch {
      return ''
    }
  }

  // One evaluate per tick while streaming: in-page snapshot (observer-backed
  // when available) or a direct DOM read computed in the same evaluate.
  // Pages without evaluate (unit-test fakes) fall back to the legacy locator
  // reads so the old semantics are preserved exactly.
  async _capSync(page, before, stats, countOnly = false) {
    if (typeof page.evaluate === 'function') {
      try {
        stats.evaluateCalls++
        const s = await page.evaluate(_museCapSync, { sel: SELECTORS, before, countOnly })
        if (s && Array.isArray(s.texts)) {
          if (s.observer) stats.observerTicks++
          else stats.fallbackTicks++
          return s
        }
      } catch { /* fall through to locator reads */ }
    }
    stats.fallbackTicks++
    const stop = await page.locator(SELECTORS.stopButton).count()
    const n = await page.locator(SELECTORS.assistant).count()
    const texts = n > before ? [await page.locator(SELECTORS.assistant).last().innerText().catch(() => '')] : []
    let error = null
    if (await page.locator(SELECTORS.errorNotice).count()) {
      error = await page.locator(SELECTORS.errorNotice).first().innerText().catch(() => 'assistant error')
    }
    const approval = (await page.locator(SELECTORS.approvalStack).count()) > 0
    let approvalText = null
    if (approval) {
      try { approvalText = ((await page.locator(SELECTORS.approvalStack).first().innerText()).trim().slice(0, 500)) || null } catch { /* ignore */ }
    }
    return { stop, count: n, texts, error, approval, approvalText, anchoredIndex: -1, anchoredText: null, observer: false }
  }

  // After setInputFiles the app consumes the input immediately and renders a
  // chip labelled with each file name in the composer (verified live). Wait
  // for those names (bounded by the old fixed sleep) instead of sleeping
  // blind; pages without waitForFunction keep the legacy sleep.
  async _waitAttachmentsNamed(p, payloads, timeoutMs) {
    const names = payloads.map((x) => (typeof x === 'string' ? path.basename(x) : x?.name)).filter(Boolean)
    if (typeof p.waitForFunction === 'function' && names.length) {
      try {
        await p.waitForFunction(({ sel, names }) => {
          const r = document.querySelector(sel)
          if (!r) return false
          const t = r.textContent || ''
          return names.every((n) => t.includes(n))
        }, { sel: SELECTORS.composerRoot, names }, { timeout: timeoutMs })
        return
      } catch { /* bounded wait elapsed; proceed like the old sleep did */ }
      return
    }
    await sleep(timeoutMs)
  }

  // Baseline must be taken AFTER the transcript finished rendering, not
  // merely after the composer appeared: on a cold navigation the composer
  // is visible while history is still streaming in, and counting then
  // mistakes the last old assistant message for the new reply (caught live
  // by the CLI autostart selfcheck). Wait for the rendered count to hold
  // steady; an empty new thread settles after two zero checks.
  async _waitBaseline(page, stats, { allowZero = false } = {}) {
    if (typeof page.evaluate !== 'function') {
      return page.locator(SELECTORS.assistant).count()
    }
    let last = -1
    let zeroStable = 0
    const start = Date.now()
    while (Date.now() - start < 8000) {
      const snap = await this._capSync(page, 0, stats, true)
      if (snap.count === last) {
        if (snap.count > 0) return snap.count
        // Zero is only trusted for a genuinely new thread: on a cold load
        // the composer renders BEFORE the transcript, so a stable zero here
        // usually means history is still streaming in (caught live: the
        // previous assistant message was mistaken for the new reply).
        if (allowZero && ++zeroStable >= 2) return 0
      } else {
        zeroStable = 0
      }
      last = snap.count
      await sleep(250)
    }
    return Math.max(last, 0)
  }

  async _composerTick(page, stats) {
    if (typeof page.evaluate === 'function') {
      try {
        stats.evaluateCalls++
        const s = await page.evaluate(_museComposerTick, SELECTORS)
        if (s && typeof s.text === 'string') return s
      } catch { /* fall through */ }
    }
    return { text: await this.composerText(), stop: await page.locator(SELECTORS.stopButton).count() }
  }

  // Wrap _runBody so the in-page observer is always torn down, even on error.
  async _run(prompt, opts = {}) {
    try {
      return await this._runBody(prompt, opts)
    } finally {
      const p = this._capPage
      this._capPage = null
      if (p && typeof p.evaluate === 'function') {
        try {
          await p.evaluate(() => {
            try { window.__museCapObs?.disconnect?.() } catch {}
            delete window.__museCapObs
            delete window.__museCap
            delete window.__museCapRoot
            delete window.__museCapSnap
          })
        } catch { /* page already gone */ }
      }
    }
  }

  /**
   * Send a prompt and wait for the assistant reply to finish streaming.
   * @returns {Promise<{reply:string, messages:string[], threadUrl:string, elapsedMs:number, error?:string, timedOut?:boolean, needsApproval?:boolean}>}
   */
  async _runBody(prompt, { timeoutMs = 240000, newThread = false, onDelta, onReady, onDispatched, files, chat } = {}) {
    const T0 = performance.now()
    const timings = {}
    const mark = (name) => { timings[name] = Math.round(performance.now() - T0) }
    const pollStats = { ticks: 0, evaluateCalls: 0, observerTicks: 0, fallbackTicks: 0 }
    const hasFiles = Array.isArray(files) && files.length > 0
    if ((!prompt || !prompt.trim()) && !hasFiles) throw new Error('prompt is empty')
    const p = await this.requirePage()
    let freshThread = false
    if (newThread) freshThread = (await this._newChat())?.fresh === true
    else if (chat !== undefined && chat !== null && chat !== '') await this._openChat(chat)
    else await this.gotoApp()
    await this.waitForComposer()
    if (!this._isAppOrigin(p.url())) throw new Error('Refusing to send outside the configured MUSE_URL origin')
    mark('composer_ready')
    // Install the in-page observer before dispatch so streaming ticks are
    // one cheap evaluate of its snapshot. Best-effort: ticks fall back to a
    // direct in-page read when it is missing/stale.
    if (typeof p.evaluate === 'function') {
      this._capPage = p
      try { pollStats.evaluateCalls++; await p.evaluate(_museCapSync, { sel: SELECTORS, before: 0, install: true }) } catch { /* fallback ticks still work */ }
    }

    // Clear any transient error notice.
    this.lastError = null

    // Attach images/videos/files (if any) before typing the prompt.
    if (hasFiles) {
      const payloads = await this._toFilePayloads(files)
      if (payloads.length) {
        await p.locator(SELECTORS.fileInput).first().setInputFiles(payloads)
        await this._waitAttachmentsNamed(p, payloads, 800)
      }
    }

    const before = await this._waitBaseline(p, pollStats, { allowZero: freshThread })

    // Focus + fill the composer. insertText is O(1) for big prompts;
    // fall back to per-key typing if the editor ignores it. When the page
    // supports waitForFunction, wait for the editor content to actually
    // match (normalized) instead of the old blind 120ms+150ms sleeps.
    const editor = p.locator(SELECTORS.editor).first()
    await editor.click()
    await p.keyboard.press('Control+A').catch(() => {})
    await p.keyboard.press('Delete').catch(() => {})
    try { if (prompt) await p.keyboard.insertText(prompt) } catch { /* fall back below */ }
    if (prompt) {
      let filled = false
      if (typeof p.waitForFunction === 'function') {
        try {
          await p.waitForFunction(({ sel, expected }) => {
            const ed = document.querySelector(sel)
            if (!ed) return false
            const v = typeof ed.value === 'string' ? ed.value : (ed.innerText || ed.textContent || '')
            const norm = (s) => String(s).replace(/\s+/g, ' ').trim()
            return norm(v) === norm(expected)
          }, { sel: SELECTORS.editor, expected: prompt }, { timeout: 900 })
          filled = true
        } catch { /* fall back to legacy typing below */ }
      }
      if (!filled) {
        await sleep(120)
        if (!(await this.composerText()).trim()) {
          await p.keyboard.type(prompt, { delay: 1 })
        }
        await sleep(150)
      }
    }
    mark('prompt_ready')

    // This callback runs INSIDE the same queue entry as target resolution and
    // collection. The shim can open SSE now without releasing the browser lock.
    if (!this._isAppOrigin(p.url())) throw new Error('Refusing to send outside the configured MUSE_URL origin')
    await onReady?.()
    const t0 = Date.now()
    mark('dispatched')
    onDispatched?.() // Record uncertainty BEFORE Enter, including a failed keypress.
    await p.keyboard.press('Enter')

    // Confirm the message actually left the composer (never resend on doubt).
    // Check first, then nap briefly between retries.
    let sent = false
    for (let i = 0; i < 10; i++) {
      const tick = await this._composerTick(p, pollStats)
      if (!tick.text.trim() || tick.stop > 0) { sent = true; break }
      if (i < 9) await sleep(100)
    }
    mark('send_confirmed')
    if (!sent) {
      // A delayed UI update is not evidence that Enter failed. Clicking Send
      // again can duplicate a dispatched operation even with an idempotency key.
      throw new Error('Send was attempted but could not be confirmed; inspect the thread before starting another operation')
    }

    // Wait for the reply to complete.
    const deadline = t0 + timeoutMs
    let started = false
    let lastText = ''
    let committed = ''
    let stableSince = Date.now()
    let timedOut = false
    let usage
    let approvalText = null
    let settledWhileStreaming = false
    let anchoredSeen = false

    while (Date.now() < deadline) {
      pollStats.ticks++
      const snap = await this._capSync(p, before, pollStats)
      const stop = snap.stop
      if (snap.approvalText) approvalText = snap.approvalText
      if (stop > 0) started = true
      const n = snap.count
      const hasAnchor = typeof snap.anchoredIndex === 'number' && snap.anchoredIndex >= 0
      if (hasAnchor) anchoredSeen = true
      if (n > before || hasAnchor) {
        if (timings.first_assistant_seen === undefined) mark('first_assistant_seen')
        // Reply identity, strongest first: (1) the assistant bubble anchored
        // right after OUR user bubble — immune to baseline miscounts during
        // cold transcript loads and to proactive Muse messages appended
        // later; (2) fallback: first new bubble by count, superseded only
        // when the last bubble visibly continues it.
        let txt
        if (hasAnchor) {
          const rawA = snap.anchoredText ?? ''
          usage = parseUsage(rawA) || usage
          txt = stripUsageSuffix(rawA) || lastText
        } else {
          const firstTxt = stripUsageSuffix(snap.texts[0] ?? '')
          const lastTxt = stripUsageSuffix(snap.texts.at(-1) ?? '')
          txt = lastTxt.startsWith(firstTxt) ? lastTxt : firstTxt
          usage = parseUsage(lastTxt.startsWith(firstTxt) ? (snap.texts.at(-1) ?? '') : (snap.texts[0] ?? '')) || usage
          if (anchoredSeen && lastText) txt = lastText
        }
        if (txt !== lastText) {
          lastText = txt
          stableSince = Date.now()
          timings.last_change = Math.round(performance.now() - T0)
        }
        const idle = Date.now() - stableSince
        // Commit only stable + monotonic growth (never a re-written draft).
        if (onDelta && txt && txt !== committed && txt.startsWith(committed) && idle >= STREAM_QUIET_MS) {
          committed = txt
          if (timings.first_delta === undefined) mark('first_delta')
          try { onDelta(committed) } catch { /* ignore */ }
        }
        // Settle fast only on strong evidence the stream finished: we saw
        // streaming start (Stop button) and it is now gone, with a new
        // assistant bubble present. Without ever seeing Stop, stay patient.
        if (stop === 0 && ((started && idle >= 300) || (!started && idle > 2500))) { mark('settled'); break }
        // Long-stable escape: Muse can keep Stop visible for background
        // work (media, browser tasks) long after the visible answer is
        // complete. If the reply text has not changed for 12s, return what
        // we have flagged instead of hanging until the deadline.
        if (started && idle >= 12000) { settledWhileStreaming = true; mark('settled'); break }
      }
      if (snap.error) {
        this.lastError = redactError(snap.error)
        mark('settled')
        break
      }
      if (snap.approval) { mark('settled'); break }
      // Observer-backed ticks are cheap (one snapshot read): poll a bit
      // faster for lower first-delta latency. Legacy locator ticks stay 300ms.
      await sleep(snap.observer ? 150 : 300)
    }
    if (timings.settled === undefined) mark('settled')
    if (Date.now() >= deadline) timedOut = true

    const rawItems = await p.locator(SELECTORS.assistant).evaluateAll(
      (els, start) => els.slice(start).map((e) => e.innerText || ''),
      before,
    )
    usage = parseUsage(rawItems.at(-1) || '') || usage
    const items = rawItems.map(stripUsageSuffix).filter(Boolean)
    const reply = stripUsageSuffix(anchoredSeen && lastText ? lastText : (items.length ? (items.at(-1).startsWith(items[0]) ? items.at(-1) : items[0]) : lastText))
    const needsApproval = (await p.locator(SELECTORS.approvalStack).count()) > 0
    if (await p.locator(SELECTORS.errorNotice).count()) {
      this.lastError = redactError(await p.locator(SELECTORS.errorNotice).first().innerText().catch(() => 'assistant error'))
    }

    // Flush any remainder that arrived after the last stable commit.
    if (onDelta && reply && reply !== committed && reply.startsWith(committed)) {
      try { onDelta(reply) } catch { /* ignore */ }
    }

    // Refresh the queue-free health snapshot from what this run proved:
    // the browser served a reply, so it is running and logged in.
    this._statusCache = { browserRunning: true, url: p.url(), loggedIn: !this.lastError, viewerId: this._statusCache?.viewerId || null, composerReady: true, profileDir: PROFILE_DIR, headless: HEADLESS }

    return {
      reply,
      messages: items,
      threadUrl: p.url(),
      elapsedMs: Date.now() - t0,
      dispatched: true,
      timings,
      pollStats,
      ...(usage ? { usage } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
      ...(timedOut ? { timedOut: true } : {}),
      ...(needsApproval ? { needsApproval: true, ...(approvalText ? { approvalText } : {}) } : {}),
      ...(settledWhileStreaming ? { settledWhileStreaming: true } : {}),
    }
  }

  /** Send a prompt and wait for the full assistant reply. */
  async chat(prompt, opts = {}) {
    return this._chatOperation(prompt, opts)
  }

  /**
   * Same as chat(), but streams incremental text.
   * @param {(fullText:string)=>void} opts.onDelta called with the cumulative reply text
   */
  async chatStream(prompt, opts = {}) {
    return this._chatOperation(prompt, opts)
  }

  async _executeChat(prompt, opts) {
    let dispatched = false
    try {
      return await this._serial(() => this._run(prompt, { ...opts, onDispatched: () => {
        dispatched = true
        opts.onDispatched?.()
      } }))
    } catch (err) {
      err.dispatched = dispatched
      throw err
    }
  }

  async _fingerprint(prompt, opts) {
    const files = []
    for (const f of opts.files || []) {
      const entry = typeof f === 'string' ? (/^[a-z][a-z\d+.-]*:/i.test(f) && !/^[a-z]:[\\/]/i.test(f) ? { url: f } : { path: f }) : f
      if (!entry) continue
      const hash = createHash('sha256')
      if (entry.path) {
        for await (const bytes of fs.createReadStream(entry.path)) hash.update(bytes)
        files.push({ path: path.resolve(entry.path), digest: hash.digest('hex') })
      } else if (entry.buffer) {
        hash.update(Buffer.isBuffer(entry.buffer) ? entry.buffer : Buffer.from(entry.buffer, 'base64'))
        files.push({ name: entry.name, mimeType: entry.mimeType, digest: hash.digest('hex') })
      } else files.push(entry) // URL identity, not mutable remote content; see README.
    }
    return createHash('sha256').update(stableJSON({ prompt, newThread: !!opts.newThread,
      chat: opts.newThread ? null : opts.chat ?? null, model: opts.model ?? null, files })).digest('hex')
  }

  // Effective target chat: explicit per-call target wins, then newThread,
  // then the operator-configured default (MUSE_DEFAULT_CHAT: title, thread
  // URL or id). Read from env at call time so tests/rotation can vary it.
  _effectiveOpts(opts) {
    const def = (process.env.MUSE_DEFAULT_CHAT || '').trim()
    if (!def || opts.newThread || (opts.chat !== undefined && opts.chat !== null && opts.chat !== '')) return opts
    return { ...opts, chat: def }
  }

  async _chatOperation(prompt, opts) {
    opts = this._effectiveOpts(opts)
    const key = opts.operationId
    if (key === undefined) return this._executeChat(prompt, opts)
    if (typeof key !== 'string' || !key.trim() || key.length > 256) {
      throw Object.assign(new Error('operation_id / Idempotency-Key must be a non-empty string of at most 256 characters'), { statusCode: 400, code: 'invalid_idempotency_key' })
    }
    const fingerprint = await this._fingerprint(prompt, opts)
    for (const [id, op] of this._operations) if (op.expiresAt <= Date.now()) this._operations.delete(id)
    let op = this._operations.get(key)
    if (op && op.fingerprint !== fingerprint) {
      throw Object.assign(new Error('Idempotency key was already used with a different request'), { statusCode: 409, code: 'idempotency_conflict' })
    }
    if (!op) {
      if (this._operations.size >= 1000) throw Object.assign(new Error('Operation ledger is full; retry later with the same key'), { statusCode: 503, code: 'ledger_full' })
      op = { fingerprint, state: 'queued', ready: false, text: '', listeners: new Set(), expiresAt: Infinity }
      this._operations.set(key, op)
      const notify = (name, value) => {
        for (const listener of op.listeners) {
          try { listener[name]?.(value) } catch { /* A disconnected client must not cancel a shared operation. */ }
        }
      }
      op.promise = this._executeChat(prompt, { ...opts,
        onReady: () => { op.ready = true; op.state = 'ready'; notify('onReady') },
        onDispatched: () => { op.state = 'dispatched' },
        onDelta: (text) => { op.text = text; notify('onDelta', text) },
      }).then((result) => { op.state = 'completed'; return result }, (err) => { op.state = 'failed'; throw err })
        .finally(() => { op.expiresAt = Date.now() + OPERATION_TTL_MS })
    }
    op.listeners.add(opts)
    try {
      if (op.ready) opts.onReady?.()
      if (op.text) opts.onDelta?.(op.text)
      return await op.promise
    } finally { op.listeners.delete(opts) }
  }

  async readLast() {
    return this._serial(() => this._readLast())
  }

  async _readLast() {
    const p = await this.requirePage()
    await this.gotoApp()
    const n = await p.locator(SELECTORS.assistant).count()
    if (!n) return { reply: '', messages: [], threadUrl: p.url() }
    const raw = await p.locator(SELECTORS.assistant).last().innerText().catch(() => '')
    const reply = stripUsageSuffix(raw)
    const usage = parseUsage(raw)
    return { reply, messages: [reply], threadUrl: p.url(), ...(usage ? { usage } : {}) }
  }

  /** List the chats shown in the Muse sidebar (Main chat, Channels, Side chats). */
  async listChats(query) {
    return this._serial(() => this._listChats(query))
  }

  // Thread rows only render while the "Side chats" panel is open (observed
  // live: rows appear/disappear with panel state, which is why listChats
  // used to flake between 0 and dozens). Wait for rows; if none arrive,
  // click the panel toggle (exact "Side chats" button) and wait again.
  async _ensureThreadRows(p) {
    if (typeof p.waitForFunction === 'function') {
      try {
        await p.waitForFunction((sel) => document.querySelectorAll(sel).length > 0, SELECTORS.threadRow, { timeout: 2000 })
        return
      } catch { /* panel may be closed; try the toggle below */ }
      try {
        await p.evaluate((sel) => {
          const btns = [...document.querySelectorAll('button')]
          const label = (b) => (b.getAttribute('aria-label') || b.textContent || '').replace(/\s+/g, ' ').trim()
          const b = btns.find((x) => /^side chats$/i.test(label(x)))
            || btns.find((x) => /side chats/i.test(label(x)) && !/new|option/i.test(label(x)))
          b?.click()
          return !!b
        }, SELECTORS.threadRow)
        await p.waitForFunction((sel) => document.querySelectorAll(sel).length > 0, SELECTORS.threadRow, { timeout: 2000 }).catch(() => {})
      } catch { /* fall through with whatever rows exist */ }
    } else {
      await sleep(400)
    }
  }

  async _listChats(query) {
    const p = await this.requirePage()
    await this.gotoApp()
    await this._ensureThreadRows(p)
    const readRows = () => p.locator(SELECTORS.threadRow).evaluateAll((els) =>
      els.map((el, index) => ({
        index,
        title: (el.innerText || '').replace(/\s+/g, ' ').replace(/\s*More thread actions\s*$/i, '').trim(),
        active: el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-selected') === 'true',
      })).filter((c) => c.title),
    )
    let chats = await readRows()
    // Rows stream in through a load-more sentinel (observed live: ~26 rows
    // first, ~51 after loading). Scroll it into view until the count stops
    // growing (bounded), so older chats are not silently missing.
    if (typeof p.waitForFunction === 'function' && typeof p.evaluate === 'function') {
      for (let i = 0; i < 12; i++) {
        const prev = chats.length
        let found = false
        try {
          found = await p.evaluate((sel) => {
            const s = document.querySelector(sel)
            if (!s) return false
            s.scrollIntoView({ block: 'center' })
            return true
          }, SELECTORS.loadMoreSentinel)
        } catch { break }
        if (!found) break
        try {
          await p.waitForFunction(({ sel, prev }) => document.querySelectorAll(sel).length > prev, { sel: SELECTORS.threadRow, prev }, { timeout: 1500 })
        } catch { break }
        chats = await readRows()
        if (chats.length === prev) break
      }
    }
    if (query) {
      const q = String(query).toLowerCase()
      chats = chats.filter((c) => c.title.toLowerCase().includes(q))
    }
    return { chats, threadUrl: p.url() }
  }

  /**
   * Open a chat. `target` can be:
   *   - a number         -> chat index from listChats()
   *   - a title/name     -> matched (substring, case-insensitive) against the sidebar
   *   - a thread URL or bare thread id (uuid) -> navigated to directly
   *   - null/undefined   -> the home / main chat
   */
  async openChat(target) {
    return this._serial(() => this._openChat(target))
  }

  async _openChat(target) {
    const p = await this.requirePage()
    const hrefBefore = typeof p.url === 'function' ? p.url() : ''
    if (target === null || target === undefined || target === '') {
      await this.gotoApp()
    } else if (typeof target === 'number') {
      if (!Number.isInteger(target) || target < 0) throw new Error('chat index must be a non-negative integer')
      await this.gotoApp()
      await this._ensureThreadRows(p)
      const row = p.locator(SELECTORS.threadRow).nth(target)
      if (!(await row.count())) throw new Error(`chat index ${target} out of range`)
      await row.click()
    } else {
      const s = String(target).trim()
      if (/^[a-z][a-z\d+.-]*:/i.test(s) || s.startsWith('//')) {
        let url
        try { url = new URL(s) } catch { throw new Error('Target must be an HTTPS thread URL on the configured MUSE_URL origin') }
        if (url.protocol !== 'https:' || url.origin !== this.appUrl.origin || url.username || url.password || !/^\/thread\/[^/]+\/?$/.test(url.pathname)) {
          throw new Error('Target must be an HTTPS thread URL on the configured MUSE_URL origin')
        }
        await this._gotoChecked(p, url.href)
      } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) {
        await this._gotoChecked(p, new URL(`/thread/${s}`, this.appUrl).href)
      } else {
        await this.gotoApp()
        await this._ensureThreadRows(p)
        const row = p.locator(SELECTORS.threadRow, { hasText: s }).first()
        if (!(await row.count())) throw new Error('no chat matching the requested target')
        await row.click()
      }
    }
    await this._waitThreadSettled(p, hrefBefore)
    await this.waitForComposer()
    return { ok: true, url: p.url() }
  }

  /** Read messages of the currently open chat (bounded: count + char budget). */
  async readChat(max = 20, { chat } = {}) {
    return this._serial(async () => {
      if (chat !== undefined && chat !== null && chat !== '') await this._openChat(chat)
      return this._readChat(max)
    })
  }

  async _readChat(max = 20, budgetChars = 12000, perMessageChars = 2000) {
    const p = await this.requirePage()
    // Select + truncate INSIDE the page so a long transcript never floods the
    // MCP host's context: keep the newest `max` messages fitting the total
    // budget, each capped per-message. `count` still reports the full total.
    const selected = await p.locator(SELECTORS.message).evaluateAll((els, { max, budgetChars, perMessageChars }) => {
      const mapped = els
        .map((el) => {
          const text = (el.innerText || '').replace(/^(You:|User message:|Assistant message:)\s*/i, '').trim()
          const media = [...new Set(
            [...el.querySelectorAll('a[href], img[src], video[src], source[src]')]
              .map((n) => n.href || n.currentSrc || n.src || (n.getAttribute && n.getAttribute('src')))
              .filter((u) => u && /^(https?:|blob:)/i.test(u)),
          )]
          return { role: el.getAttribute('data-message-role') || '', text, ...(media.length ? { media } : {}) }
        })
        .filter((m) => m.text || (m.media && m.media.length))
      const picked = []
      let used = 0
      for (let i = mapped.length - 1; i >= 0 && picked.length < max; i--) {
        let m = mapped[i]
        if (m.text.length > perMessageChars) m = { ...m, text: m.text.slice(0, perMessageChars), truncated: true }
        const cost = m.text.length
        if (picked.length > 0 && used + cost > budgetChars) break
        picked.push(m)
        used += cost
      }
      picked.reverse()
      return { messages: picked, count: mapped.length, truncated: picked.length < mapped.length }
    }, { max, budgetChars, perMessageChars })
    return { messages: selected.messages, count: selected.count, truncated: selected.truncated, threadUrl: p.url() }
  }

  /** Extract media links (images/videos/attachments) from a chat's messages, optionally downloading. */
  async chatMedia(chat, opts = {}) {
    return this._serial(() => this._chatMedia(chat, opts))
  }

  async _chatMedia(chat, { download = false, dir } = {}) {
    const p = await this.requirePage()
    if (chat !== undefined && chat !== null && chat !== '') await this._openChat(chat)
    else await this.gotoApp()
    const items = await p.locator(SELECTORS.message).evaluateAll((els) =>
      els
        .map((el, index) => {
          const role = el.getAttribute('data-message-role') || ''
          const urls = [...new Set(
            [...el.querySelectorAll('a[href], img[src], video[src], source[src]')]
              .map((n) => n.href || n.currentSrc || n.src || (n.getAttribute && n.getAttribute('src')))
              .filter((u) => u && /^(https?:|blob:)/i.test(u)),
          )]
          const text = (el.innerText || '').replace(/^(You:|User message:|Assistant message:)\s*/i, '').replace(/\s+/g, ' ').trim()
          return { index, role, text: text.slice(0, 120), urls }
        })
        .filter((m) => m.urls.length),
    )
    const all = [...new Set(items.flatMap((m) => m.urls))]
    const result = { items, urls: all, count: all.length, threadUrl: p.url() }
    if (download && all.length) result.downloads = await this._downloadMedia(all, dir)
    return result
  }

  async downloadMedia(urls, dir) {
    return this._serial(() => this._downloadMedia(urls, dir))
  }

  async _downloadMedia(urls, dir) {
    // Default beside the Chrome profile (user-data area), NOT inside the
    // repo checkout: downloaded media is private output, and the repo tree
    // is the place most likely to be synced/shared by accident.
    const outDir = dir || path.join(path.dirname(PROFILE_DIR), 'downloads')
    fs.mkdirSync(outDir, { recursive: true })
    const p = this.page
    const saved = []
    for (const u of urls) {
      try {
        let buf = null
        let mime = ''
        // Prefer fetching inside the page: handles blob: URLs and cookie-authed http.
        if (p && !p.isClosed()) {
          const r = await p.evaluate(async (url) => {
            try {
              const res = await fetch(url)
              const ab = await res.arrayBuffer()
              const bytes = new Uint8Array(ab)
              let s = ''
              const CH = 0x8000
              for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH))
              return { ok: res.ok, status: res.status, mime: res.headers.get('content-type') || '', b64: btoa(s), len: bytes.length }
            } catch (e) { return { ok: false, error: String(e) } }
          }, u)
          if (r && r.ok && r.b64) { buf = Buffer.from(r.b64, 'base64'); mime = r.mime }
          else if (r && r.error) throw new Error(r.error)
        }
        if (!buf) {
          const res = await fetch(u)
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          buf = Buffer.from(await res.arrayBuffer())
          mime = res.headers.get('content-type') || ''
        }
        const ext = mime.includes('mp4') ? '.mp4' : mime.includes('webm') ? '.webm' : mime.includes('webp') ? '.webp'
          : mime.includes('png') ? '.png' : (mime.includes('jpeg') || mime.includes('jpg')) ? '.jpg' : mime.includes('gif') ? '.gif' : ''
        let name = 'media'
        try { name = decodeURIComponent(new URL(u).pathname.split('/').pop() || 'media') } catch { /* blob: -> uuid */ }
        name = path.posix.basename(name.replace(/\\/g, '/')).replace(/[<>:"|?*\x00-\x1f]/g, '_') || 'media'
        if (!path.extname(name)) name += ext || '.bin'
        const dest = path.join(outDir, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}-${name}`)
        fs.writeFileSync(dest, buf)
        saved.push({ url: u.startsWith('blob:') ? 'blob' : u, file: dest, bytes: buf.length, mime })
      } catch (e) {
        saved.push({ url: u.startsWith('blob:') ? 'blob' : u, error: redactError(e) })
      }
    }
    return { dir: outDir, saved }
  }

  /** Diagnostic: dump transcript HTML so selectors can be re-verified. */
  async dumpDom(maxChars = 4000) {
    return this._serial(() => this._dumpDom(maxChars))
  }

  async _dumpDom(maxChars = 4000) {
    const p = await this.requirePage()
    await this.gotoApp()
    // Slice in the page: never pull the whole transcript HTML across CDP.
    return p.evaluate(({ sels, maxChars: limit }) => {
      const pick = (s) => document.querySelector(s)
      const log = pick('[role="log"]')
      const first = pick('[data-message-item]')
      const container = log || (first && first.parentElement) || document.body
      return {
        url: location.href,
        title: document.title,
        counts: {
          messages: document.querySelectorAll(sels.message).length,
          assistant: document.querySelectorAll(sels.assistant).length,
          user: document.querySelectorAll(sels.user).length,
          editor: document.querySelectorAll(sels.editor).length,
        },
        hasApproval: !!document.querySelector(sels.approvalStack),
        html: (container.outerHTML || '').slice(0, limit),
      }
    }, { sels: SELECTORS, maxChars })
  }

  async close() {
    return this._serial(() => this._close())
  }

  async _close() {
    this._statusCache = null
    if (this.browser) {
      // CDP-attached: disconnect only, never kill the user's browser.
      await this.browser.close().catch(() => {})
      this.browser = null
      this.ctx = null
      this.page = null
      return { ok: true, disconnected: true }
    }
    if (this.ctx) {
      await this.ctx.close().catch(() => {})
      this.ctx = null
      this.page = null
    }
    return { ok: true }
  }
}

export const driver = new MuseDriver()
export default driver
