# Muse-Chat-MCP

[![CI](https://github.com/TriSBie/muse-chat-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/TriSBie/muse-chat-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node ≥18](https://img.shields.io/badge/Node-%E2%89%A518-green.svg)](package.json)

**Use Meta Muse — the [muse.ai](https://muse.ai) "Hatch" agent — from any MCP client or any OpenAI-compatible client, with your own account and quota.**

Muse has no public API: its chat is an **encrypted WebSocket** (`wss://hatch.metaaivm.com/v1/noise`, an X25519 + HKDF + AES‑GCM + Ed25519 *Noise* transport). So instead of re‑implementing the protocol, this project **drives your real, logged‑in Chrome** with Playwright: the app performs all the crypto itself, and we type into the composer and read the rendered reply.

That gives you two front doors:

| Front door | What it is | Use it from |
| --- | --- | --- |
| **MCP server** (stdio) | 12 browser/session tools, listed below | OpenCode V2, Claude Desktop, Cursor, any MCP host |
| **OpenAI-compatible shim** (HTTP) | Authenticated `/v1/models`, `/v1/chat/completions` (JSON + SSE) and session reads | compatible clients / OpenCode V2 provider |

Plus a tiny **CLI** (`muse-cli.mjs`) for one-shot generation from scripts.

> [!IMPORTANT]
> This drives **your** browser and **your** Muse account. It ships with **no** credentials, no Chrome profile, and no captured traffic — you sign in to your own Meta account on first run. See [Disclaimer](#disclaimer).

This is a local hardening/OpenCode V2 fork of the MIT upstream, not an official
Meta/Muse integration. See [NOTICE](NOTICE.md), [SECURITY](SECURITY.md),
[use policy](docs/POLICY.md) and [architecture](ARCHITECTURE.md) before enabling
account access. MCP-only is the safe default example; HTTP requires a token.

---

## Features

- **MCP tools** over stdio — drop-in for Claude Desktop / opencode / any MCP host.
- **OpenAI-compatible HTTP shim** with **real streaming** (SSE), correct `finish_reason`, and `/v1` error objects.
- **Optional prompt-injected tool decisions** — off by default; explicit `MUSE_ALLOW_PROMPT_TOOLS=1` enables experimental `tool_calls`, not native execution.
- **Attachments** — send images/video with a prompt (MCP `files`, OpenAI `image_url` parts, CLI `-f`).
- **Sessions & media** — list/open/read/send in any Muse chat, and pull out the images/videos Muse generates (links + download).
- **Muse Manual** — a living guide to Muse's video/image/content capabilities at [`manual/MUSE_MANUAL.md`](manual/MUSE_MANUAL.md), regenerated with `node manual/interview.mjs`.
- **Reuses your existing login** via a dedicated Chrome profile, or attaches to a Chrome you already run with `--remote-debugging-port=9222`.
- **Never kills your browser**: when attached over CDP it only *disconnects* on close.
- **Resilient**: if the profile is locked by a running Chrome, it auto-attaches over CDP instead of failing.
- **Correct streaming**: only stable, monotonic text is emitted, so a rewrite mid-answer never duplicates.
- **Atomic thread routing** and explicit-key retry protection share one browser queue across MCP and HTTP.
- No browser download — it uses your **installed** Chrome via [`playwright-core`](https://www.npmjs.com/package/playwright-core).

---

## Requirements

- **Node.js ≥ 18** (tested on v24).
- **Google Chrome** (or Edge) installed.
- A **Meta account** with access to Muse.
- Windows / macOS / Linux (paths in the examples are Windows; adjust for your OS).

---

## Install

From npm (as an MCP server in OpenCode, no clone needed — note the `-p`
package flag and the `muse-mcp` bin name):

```jsonc
"muse": {
  "type": "local",
  "command": ["npx", "-y", "-p", "muse-chat-mcp", "muse-mcp"]
}
```

From source:

```bash
git clone https://github.com/TriSBie/muse-chat-mcp.git
cd muse-chat-mcp
npm install
```

`npm install` installs `playwright-core`, the MCP SDK, Zod and their transitive
dependencies. It does **not** download a browser; an installed Chrome/Edge is
required. Contributors/CI should use `npm ci` with the lockfile.

Setup helpers (from a clone or a global install):

```bash
node muse-server.mjs --print-config            # print a ready OpenCode config snippet
node muse-server.mjs --write-config=./opencode.json  # write it only if the file does not exist
node muse-server.mjs --doctor                  # PASS/WARN/FAIL checks (Node, Chrome, profile, token, port)
```

Recommended: create a dedicated side chat in the Muse UI (e.g. “OpenCode
bridge”), then set `MUSE_DEFAULT_CHAT` to its title or thread URL so bridge
traffic does not pollute your main chat.

## First run (log in once)

```bash
npm run selftest          # launches Chrome, prints login/browser state, then closes
```

A Chrome window opens to `https://muse.ai`. Self-test reports state and closes;
if you need time to sign in, start MCP and approve `muse_login` (waits up to five
minutes by default). When `muse_status` reports `"loggedIn": true`, you're ready.
The profile is resolved in this order: `MUSE_PROFILE_DIR`, an existing legacy
`<repo>/.muse-profile`, then `%LOCALAPPDATA%/muse-chat-mcp/profile` on Windows or
`${XDG_DATA_HOME:-~/.local/share}/muse-chat-mcp/profile` elsewhere. Existing logins
are not moved or deleted. Treat this directory as a credential store.

---

## Use it as an MCP server

### OpenCode V2 quickstart (MCP-only)

Merge into your own OpenCode config, using an absolute path (do not overwrite
unrelated settings). This starts no HTTP listener and asks before every Muse tool:

```jsonc
{
  "mcp": {
    "servers": {
      "muse": {
        "type": "local",
        "command": ["node", "/absolute/path/to/Muse-Chat-MCP/muse-server.mjs"],
        "protocol": "legacy",
        "environment": { "MUSE_SHIM_PORT": "0" },
        "timeout": { "catalog": 30000, "execution": 600000 }
      }
    }
  },
  "permissions": [
    { "action": "muse_*", "resource": "*", "effect": "ask" }
  ]
}
```

Then inspect `/mcps`, approve `muse_status`/`muse_login` as needed, and choose an
explicit side thread before sending. `catalog` is tool listing; `execution`
bounds calls. The SDK uses classic MCP, so `protocol: "legacy"` avoids V2 discovery
probes spawning an extra local process. Full commented MCP+provider variant:
[`examples/opencode.jsonc`](examples/opencode.jsonc). Official V2 references:
[MCP](https://opencode.ai/docs/mcp-servers), [providers](https://opencode.ai/docs/providers).

### Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "muse": {
      "command": "node",
      "args": ["/absolute/path/to/Muse-Chat-MCP/muse-server.mjs"],
      "env": { "MUSE_SHIM_PORT": "0" }
    }
  }
}
```

### MCP tools

| Tool | Arguments | Returns |
| --- | --- | --- |
| `muse_status` | – | browser / login / composer state |
| `muse_login` | `timeout_sec?` | waits for Meta sign-in to complete |
| `muse_new_chat` | – | navigates to the home composer |
| `muse_chat` | `prompt`, `timeout_sec?`, `new_thread?`, `files?`, `chat?`, `operation_id?` | `{ reply, messages, threadUrl, elapsedMs, usage?, timedOut?, needsApproval?, error?, … }` |
| `muse_read_last` | – | latest assistant message (no send) |
| `muse_chats` | `query?` | list chats (Main chat / Channels / Side chats), optional title filter |
| `muse_open_chat` | `target` | open a chat (title, index, URL, or id) |
| `muse_read_chat` | `chat?`, `max?` | messages of a chat (all roles, with media links) |
| `muse_media` | `chat?`, `download?`, `dir?` | image/video/attachment links from a chat (optionally downloaded) |
| `muse_dump_dom` | `max_chars?` | element counts + transcript HTML (selector debugging) |
| `muse_close` | – | closes the browser (disconnect-only if CDP-attached) |

Typical flow: `muse_status` → (if needed `muse_login`) → `muse_chat { prompt }`.

### Attachments (images & video)

`muse_chat` accepts a `files` array — local paths or HTTPS URLs — and attaches them to the
message before sending:

```jsonc
{ "name": "muse_chat", "arguments": { "prompt": "What is in this image?", "files": ["C:\\path\\frame.jpg", "https://host/clip.mp4"] } }
```

Muse accepts images, video and documents (the composer's file input has **no** `accept`
filter). Files are set directly on the hidden composer input — no OS file dialog.

### Sessions (multiple chats)

Muse has a **Main chat** plus **Channels** and **Side chats** (each a `muse.ai/thread/<id>`).
List them, then target any one for reading or sending:

- **MCP** — `muse_chats`, `muse_open_chat { target }`, `muse_read_chat { chat?, max? }`, and `muse_chat { …, chat }` where the target is a title, index, thread URL, or thread id.
- **HTTP** — `GET /v1/muse/chats` (list) and `GET /v1/muse/chat?target=<name|index|url>&max=100` (read); send with header `x-muse-chat: <name|index|url>` (or body `chat`).
- **CLI** — `--list-chats`, `--read [<chat>]`, `--chat <chat>`.

Omitting the target continues the **current** thread (which may not be Main).
`new_thread` / `x-muse-thread: new` takes precedence over a target. A send resolves,
sends and collects atomically; a separate open followed by a later send is not a
cross-client reservation. Filtered lists return the original `index`, not the
position in the filtered result. Sidebar discovery remains known-flaky (observed
counts can vary from 51 to 0); use a known same-origin thread URL when possible.

> Muse can generate images/video **inside a chat** (it replies with share links) — use a
> session read or the media tools to retrieve them.

### Media (generated images & video)

When asked, Muse makes media and replies with a share link (`https://muse.ai/files/<…>/….mp4|.png`).
Extract and download them:

- **MCP** — `muse_media { chat?, download?, dir? }`.
- **HTTP** — `GET /v1/muse/media?target=<chat>&download=1&dir=<dir>`.
- **CLI** — `--media [<chat>] [--download] [--dir <dir>]`.

Links are public (anyone with the link can view) but expire (~2 days) — download to keep them.

---

## Use the OpenAI-compatible shim

The shim defaults to loopback **port 8787**, but starts only with a valid
`MUSE_SHIM_TOKEN` (32–1024 printable non-space characters). Generate a random
token locally and set the same value in the server and clients:

```bash
# POSIX shell; keep the value private, never commit it
export MUSE_SHIM_TOKEN="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
node muse-server.mjs --serve-only
```

```powershell
# PowerShell alternative
$env:MUSE_SHIM_TOKEN = node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
node muse-server.mjs --serve-only
```

In MCP mode, a missing/invalid token disables only the shim and logs a warning;
stdio MCP still works. `--serve-only` exits with an error instead. Use
`MUSE_SHIM_PORT=0` for MCP-only. `MUSE_SHIM_ALLOW_INSECURE=1` explicitly bypasses
auth for isolated dev/tests and logs WARNING; never use it with a private session
on a shared network. Non-loopback bind is refused without that escape hatch.

Every data route, including `/health`, needs `Authorization: Bearer <token>`.
Only loopback Host headers (`127.0.0.1`, `localhost`, `[::1]`, optional port) are
accepted. Browser origins are rejected by default; exact origins may be allowed
with `MUSE_SHIM_ORIGINS=https://app.example,http://localhost:3000`. Allowed-origin
OPTIONS preflight returns CORS metadata without a token, never session data;
actual requests still require auth. POST requires `Content-Type: application/json`.
There is no CORS `*`. Token holders can upload local files and read account data.

| Route | Purpose |
| --- | --- |
| `GET /v1/models` | model list |
| `POST /v1/chat/completions` | chat completions (stream + non-stream, tools) |
| `GET /health` | browser / login state |
| `GET /v1/muse/chats` | list Muse chats |
| `GET /v1/muse/chat?target=…` | read a chat (optionally opening it first) |
| `GET /v1/muse/media?target=…` | media links in a chat (add `download=1` to save) |

```bash
curl http://127.0.0.1:8787/v1/models -H "Authorization: Bearer $MUSE_SHIM_TOKEN"

curl http://127.0.0.1:8787/v1/chat/completions \
  -H "content-type: application/json" \
  -H "Authorization: Bearer $MUSE_SHIM_TOKEN" \
  -H "Idempotency-Key: unique-operation-123" \
  -d '{"model":"muse-spark-1.3","messages":[{"role":"user","content":"Summarize what Muse is in 2 sentences."}]}'
```

### Any OpenAI client

```python
import os
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key=os.environ["MUSE_SHIM_TOKEN"])
r = client.chat.completions.create(
    model="muse-spark-1.3",
    messages=[{"role": "user", "content": "Write a haiku about browsers."}],
    stream=True,
)
for chunk in r:
    print(chunk.choices[0].delta.content or "", end="")
```

### OpenCode V2 provider (optional)

Enable port 8787 and pass `MUSE_SHIM_TOKEN` to the **same MCP process**, then add
the provider below. See the commented example for the complete merge. Set the
environment on the OpenCode background service, not just a newly opened client.
Do not start a second bridge against the same profile. Provider sends are not
protected by MCP tool `ask` rules; use only with explicit consent to send.

```jsonc
"providers": {
  "muse-local": {
    "package": "@opencode/ai/providers/openai-compatible",
    "name": "Muse (local shim)",
    "settings": {
      "baseURL": "http://127.0.0.1:8787/v1",
      "apiKey": "{env:MUSE_SHIM_TOKEN}",
      "headerTimeout": 600000,
      "chunkTimeout": 600000
    },
    "models": {
      "muse": {
        "name": "Muse (UI alias)",
        "capabilities": { "tools": false, "input": ["text"], "output": ["text"] },
        "limit": { "context": 16384, "input": 12288, "output": 4096 }
      }
    }
  }
}
```

### Shim behavior

- **Streaming** — an in-page `MutationObserver` keeps a DOM snapshot that the driver reads with one evaluate per tick (direct DOM read fallback when the observer is absent/stale); stable, monotonically growing text is re-emitted and each result carries `timings`/`pollStats`. A successful stream has exactly one `finish_reason`, then `[DONE]`. Target/file preparation errors stay JSON before SSE. Errors after headers emit `event: error` with `{"error":{…}}` then close, without a fake `stop` or `[DONE]`.
- **Terminal failures** — non-stream timeout is 504, human approval is 409, assistant/send errors are 502 even with partial text. Inspect Muse before starting a different operation after uncertain send/timeout. No automatic approval or second send click occurs.
- **Tools** — ignored with a log by default. `MUSE_ALLOW_PROMPT_TOOLS=1` opts into decision-only prompt injection and best-effort parsing, not native function calling or an execution sandbox. Keep model metadata `tools: false` by default.
- **Attachments** — top-level `files` plus parts from only the latest user/tool message. Remote URLs and redirects must be HTTPS; local paths / `{path}` / base64 `{buffer,name,mimeType}` remain supported for trusted clients. `file:`, `data:` and HTTP URLs are rejected (use a buffer for inline bytes).
- **Context** — system and developer text is joined with only the latest user/tool text, separated by blank lines. No role markers or conversation wrapper; earlier history is **not** replayed. Direct MCP prompts are verbatim; context resides in Muse's thread.
- **Sessions** — target a chat with header `x-muse-chat: <title|index|url>` (or body `chat`); read chats via `GET /v1/muse/chats` and `GET /v1/muse/chat`.
- **Headers** — `x-muse-thread: new` (navigate to `/` first), `x-muse-timeout-ms`.
- **Usage** — the UI suffix (e.g. `243.2k in / 34 out`) is parsed before removal from reply/messages/deltas and returned as OpenAI usage. `k`/`m` UI counts may be rounded or cumulative upstream; they are not a verified billing record. If unavailable, both input/output fall back to `ceil(text.length / 4)` estimates (minimum 1).
- **Models** — IDs from `/v1/models` are aliases for the currently selected Muse UI model, not a switch. Unknown IDs return 404 `model_not_found`.

### Safe retries

Send a unique `Idempotency-Key` per intended HTTP operation, or `operation_id` in
MCP `muse_chat`. Same key + fingerprint joins an in-flight operation (even after
dispatch) or replays the settled result/error for five minutes. Changed prompt,
target, model or file digest with the same key returns 409. Local file/buffer
bytes are hashed; remote attachments use URL identity (prefer immutable URLs).
The ledger is bounded to 1,000 entries and records dispatch **before** Enter.

No key means **no deduplication**, even for identical content. OpenCode/provider
retries do not automatically supply stable per-operation keys; never configure a
single constant key for every request. The ledger is memory-only: restart, TTL
expiry and other bridge processes can send again. A failed/approval/timeout
operation is replayed as that failure, not resumed or resent. Inspect the thread
before issuing a new key. This is not an exactly-once upstream guarantee.

---

## Use the CLI

`muse-cli.mjs` uses `MUSE_SHIM_TOKEN` for health and all requests, verifies the
health `service` identity before reuse, and refuses unrelated responders. It may
auto-start `--serve-only` when no listener exists, then shuts down only that child.
A health timeout while the browser is busy does not trigger a second server.

```bash
node muse-cli.mjs "Explain what a B-tree is in 2 sentences."          # streams to stdout
node muse-cli.mjs --no-stream -s "Output ONLY raw code." "Write ..."   # exact final code
node muse-cli.mjs -f ./frame.jpg "Write a Facebook caption for this image."  # attach image/video
node muse-cli.mjs --list-chats                                        # list Muse chats
node muse-cli.mjs --read "Video creation capability"                  # read a chat
node muse-cli.mjs --chat "Reply with pong" "hi"                       # send into a chat
echo "<file>" | node muse-cli.mjs -s "Review this file"                # stdin prompt
npm run muse -- "hello"                                                # via package.json
```

Options: `-s/--system`, `-m/--model`, `-t/--timeout`, `-f/--file <path|url>` (repeatable), `--chat <name|index|url>`, `--list-chats`, `--query <text>`, `--read [<chat>]`, `--media [<chat>]`, `--download`, `--dir <dir>`, `--new-thread`, `--no-stream`, `--json`, `--base` (or env `MUSE_SHIM_URL`).

---

## Architecture

```
MCP client (Claude Desktop / opencode / …)      OpenAI client (SDK / opencode provider)
        │ stdio (JSON-RPC)                                │ HTTP  /v1/*
        ▼                                                  ▼
   muse-server.mjs  ───────────►  muse-openai-shim.mjs  ────┘
        │  (MCP tools)                   (SSE + JSON)
        └──────────────┬──────────────────────────┘
                       ▼
                 muse-driver.mjs        playwright-core
                       ▼
        Chrome (dedicated user-data profile)  ──►  https://muse.ai
```

Full transaction, context, ledger and failure-mode contracts:
[ARCHITECTURE.md](ARCHITECTURE.md).

### Why a browser driver?

Captured from a real session (endpoints + WS frames), Muse chat is **not** REST/SSE:

| Signal | Value |
| --- | --- |
| App | Next.js on Vercel, fronted by Meta `fwdproxy` |
| Auth | cookie-based: `POST /api/auth/check` → `{ ok, access_token, viewer_id }` |
| Session | `GET /api/session` → assigned VM `wss://<vm_id>.metaaivm.com/` |
| Wake | `POST /api/hatch/vm/wake` |
| Chat transport | WebSocket `wss://hatch.metaaivm.com/v1/noise` — RPC methods `chat.stream`, `chat.history`, `chat.mark_seen` |
| Frames | **encrypted binary** (Noise handshake), signed `auth_token`/`notary_token` in the WS URL |
| `/api/falco` | telemetry only — **not** chat |

This project uses the real browser. A future transport would need a separate
authorization, terms/legal and reliability review ([roadmap](#roadmap)).

### Selectors

| Purpose | Selector |
| --- | --- |
| Composer root | `[data-hatch-composer-root]` |
| Editor | `[data-hatch-composer-root] textarea` (fallback `[data-lexical-editor="true"]`) |
| Send | `Enter` key |
| Attach | `[data-hatch-composer-root] input[type="file"]` (hidden; `setInputFiles`) |
| Chat list | `[data-testid="hatch-thread-row"]` |
| Streaming | `[data-testid="hatch-composer-stop-button"]` |
| Messages | `[data-message-item]` with `data-message-role="user" \| "assistant"` |
| Error | `[data-testid="assistant-response-error-notice"]` |
| Auth probe | page-origin `fetch('/api/auth/check', { method: 'POST' })` |

---

## Diagnostic capture safety

Prefer synthetic tests and sanitized DOM/traffic summaries. If you need to inspect
authenticated traffic, do it **locally** with tools you control and only for your
own authorized account. A raw HAR may contain cookies, access tokens, signed
WebSocket URLs, prompts and private files even when it looks innocuous. Do not
upload it to a coding agent, chat or public issue; redaction must be manually
checked before any sharing. Git ignore is only a guardrail, not secret protection.

If a session may have leaked, revoke/terminate active sessions through the
account's security settings, sign in again, rotate `MUSE_SHIM_TOKEN` and inspect
Git history/logs/backups for copies. Deleting the HAR does not revoke credentials.
See [SECURITY.md](SECURITY.md) for private reporting.

---

## Configuration (environment)

| Variable | Default | Meaning |
| --- | --- | --- |
| `MUSE_PROFILE_DIR` | existing legacy profile, else OS user-data path | dedicated Chrome profile (holds your login) |
| `MUSE_URL` | `https://muse.ai/` | HTTPS app URL; origin allowlist for thread navigation |
| `MUSE_CHANNEL` | `chrome` | `chrome` or `msedge` |
| `MUSE_HEADLESS=1` | off | run headless (log in headed first) |
| `MUSE_CDP` | – | attach to an existing Chrome at this URL (e.g. `http://127.0.0.1:9222`) instead of launching |
| `MUSE_STREAM_QUIET_MS` | `600` | streaming stability window (skip mid-message draft rewrites) |
| `MUSE_LAUNCH_TIMEOUT_MS` | `60000` | launch / navigation timeout |
| `MUSE_SHIM_PORT` | `8787` | shim port (`0` disables the shim) |
| `MUSE_SHIM_HOST` | `127.0.0.1` | shim bind host |
| `MUSE_SHIM_TOKEN` | – | required 32–1024 printable non-space character Bearer secret for HTTP |
| `MUSE_SHIM_TOKEN_FILE` | – | token file path, or `auto` (`shim-token` beside the profile dir; generated on first shim start, read by server + CLI) |
| `MUSE_DEFAULT_CHAT` | – | default Muse thread (title, thread URL or id) for chats without an explicit target — recommended: a dedicated side chat instead of main |
| `MUSE_SHIM_ALLOW_INSECURE=1` | off | explicit dev-only auth bypass / remote-bind escape hatch, logs WARNING |
| `MUSE_SHIM_ORIGINS` | none | comma-separated exact browser origins (no trailing slash); CLI without Origin unaffected |
| `MUSE_ALLOW_PROMPT_TOOLS=1` | off | opt-in experimental decision-only prompt tool schemas |
| `MUSE_SHIM_TIMEOUT_MS` | `240000` | default shim request timeout |
| `MUSE_SHIM_MODELS` | `muse-spark-1.3,muse-spark-1.3-contributor,muse` | advertised model ids |
| `MUSE_SHIM_URL` | `http://127.0.0.1:8787/v1` | shim base url used by the CLI |
| `MUSE_CLI_AUTOSTART=0` | off | disable the CLI auto-starting a shim |
| `MUSE_TOOLSET=core` | `full` | `core` registers only `muse_status`/`muse_chat`/`muse_read_last` (smaller MCP surface) |
| `MUSE_DEBUG_TIMINGS=1` | off | keep `timings`/`pollStats` diagnostics in MCP chat results (stripped by default) |

---

## Troubleshooting

- **`loggedIn: false`** → run `muse_login` (or `npm run selftest`) and sign in in the Chrome window.
- **`composerReady: false`** after login → `node muse-server.mjs --dump-dom`; if the DOM changed, re-derive selectors and update `SELECTORS` in `muse-driver.mjs`.
- **Empty reply / `timedOut`** → raise `timeout_sec`; agent tasks (browsing, VM work) can take minutes. `needsApproval: true` means Muse is waiting on an in-app approval you must click.
- **Chrome profile locked** → expected if a Chrome already uses `.muse-profile`. The driver auto-attaches to `http://127.0.0.1:9222` in that case; otherwise close that window, or start Chrome with `--remote-debugging-port=9222` and set `MUSE_CDP`.
- **`npm` blocked in PowerShell** → call `& "C:\Program Files\nodejs\npm.cmd"` instead of `npm`.
- **401 / shim disabled** → set the same valid `MUSE_SHIM_TOKEN` on bridge and client; MCP-only needs no token with `MUSE_SHIM_PORT=0`.
- **Approval / uncertain send** → inspect the exact Muse thread and requested action; do not automatically resend with a new key or click approval.

## Limitations

- **Stateful context** — only the latest turn plus system/developer text is sent; context lives in the selected Muse thread, not an OpenAI transcript replay. New-thread creation is best-effort UI automation.
- **One serialized browser** — no cross-client implicit-thread isolation, queue bounds on waiting time, or protection across separate processes. Use explicit targets and one process per profile/CDP page.
- **Model IDs are aliases**, not a UI-model switch. Conservative OpenCode limits are client budgets, not measured upstream model limits.
- **Usage** may be rounded UI data; when missing it is a length/4 estimate, not metering proof.
- **Chat listing is flaky** (observed 51 vs 0 rows); original row indices are retained but can change after UI reordering. No selector changes without DOM evidence.
- **Tool decisions are opt-in prompt injection**, not native calls; in-app approval must remain human-controlled.
- **Retry ledger is memory-only**, explicit-key only, five-minute replay after settlement. No exactly-once guarantee after restarts/TTL or unkeyed provider retries.
- **DOM-driven** — a Muse UI change can break selectors; `muse_dump_dom` is the escape hatch.

## Development and release checks

```bash
npm ci
node --check muse-server.mjs
node --check muse-driver.mjs
node --check muse-openai-shim.mjs
node --check muse-cli.mjs
node --test test/
npm pack --dry-run
git diff --check
```

Tests use fake browsers/drivers and a synthetic local HTTP listener, never a
live Muse send or login. CI covers Node 18/20/22 on Ubuntu and Windows. The npm
`files` allowlist excludes profiles, dependencies, downloads and captures.

Release note: `muse-chat-mcp` remains the upstream package name; a registry lookup
during preparation returned 404 (not published/unclaimed **at that time**, not a
reservation). This fork has not been published and this patch does not authorize
publication. Before release, recheck ownership/name, identify the actual public
fork URL and private security contact, audit the lockfile/packed artifact and
obtain legal/terms review. Upstream repository metadata and copyright are retained.

---

## Roadmap

- [ ] Evaluate a supported official API or alternative transport only after authorization, ToS/legal and account-safety review; retain browser fallback and transaction contracts.
- [ ] Native tool-calling passthrough for clients that support it.
- [ ] Improve sidebar discovery only with current sanitized DOM evidence; durable retry recovery would require a separate design.

## Disclaimer

This is an **unofficial, unaffiliated** tool. It automates *your own* logged-in browser session and does not bundle, proxy, or share anyone's credentials. Use it only with an account you are entitled to use, and respect Muse's / Meta's Terms of Service and your local laws. The maintainers are not responsible for misuse or for any consequences of using this software. There is **no** API key, Chrome profile, or captured traffic in this repository — you bring your own.

## License

[MIT](LICENSE) © 2026 duclm1x1
