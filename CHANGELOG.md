# Changelog

All notable changes to this fork are documented here. Format follows
[Keep a Changelog](https://keepachangelog.com/); versions follow SemVer-like
0.x milestones (breaking changes may occur in minor bumps while pre-1.0).

## [0.2.3] — 2026-12-12

### Fixed
- Chat turns no longer hang when Muse has already answered: Stop /
  approval / error detection now requires the elements to be *visible*
  (hidden mounted elements previously blocked the settle condition
  indefinitely).
- Long-stable escape: if the reply text has not changed for 12s while
  streaming was in progress (e.g. Muse keeps working in the background
  after answering), the turn returns what it has flagged
  `settledWhileStreaming` instead of waiting for the full deadline.
- Reply identity locks onto the first new assistant bubble, so proactive
  Muse messages appended to the main thread during a turn can no longer
  be captured as the reply.

## [0.2.3] — 2026-12-12

### Fixed
- Turns no longer hang when Muse has already answered: Stop/approval/
  error detection requires the elements to be visible (hidden mounted
  elements previously blocked settling indefinitely), and a reply whose
  text is stable for 12s while streaming returns flagged
  `settledWhileStreaming` instead of waiting for the full deadline.
- Reply capture now anchors to the assistant bubble immediately after
  our own user message, so cold-load baseline miscounts and proactive
  Muse messages appended during a turn can no longer be captured as
  the reply (caught live by selfcheck: previous-turn token returned).

## [0.2.2] — 2026-12-12

### Added
- `MUSE_DEFAULT_CHAT`: route chats without an explicit target to a
  dedicated Muse thread (title, thread URL or id) instead of the main
  chat. Explicit per-call targets and `new_thread` still win.
- `MUSE_SHIM_TOKEN_FILE` (`auto` = `shim-token` beside the profile dir):
  one generated token file shared by MCP server, CLI and provider setup.
- `muse-mcp --doctor`: PASS/WARN/FAIL setup diagnostics (Node, browser
  launch, profile, login, token, port, default chat) with no secrets printed.
- `muse-mcp --print-config` / `--write-config=<path>`: print or safely
  create an OpenCode config snippet (refuses to overwrite existing files).

### Fixed
- Cold-load baseline: transcript must finish rendering before the
  assistant-count baseline is taken, so a previous reply can no longer be
  mistaken for the new one after a fresh browser start.

## [0.2.1] — 2026-12-12

### Added
- Approval text surfaced with `needsApproval` results (and in shim 409
  errors) so the waiting request is visible without opening the browser.
- Attachment waits are condition-based (composer shows the file names,
  verified live) instead of fixed sleeps, with the old bounded sleep as
  fallback.
- `listChats` scrolls the load-more sentinel until the row count stops
  growing, so older side chats are not silently missing.
- Adaptive streaming poll: 150ms ticks when the in-page observer snapshot
  is active, 300ms on the legacy locator path.
- Attachment size cap (50MB) and fetch timeout on remote attachments.
- Warning when `MUSE_URL` points at a non-`muse.ai` origin.
- Dependabot configuration; SHA-pinned GitHub Actions in CI and Pages
  workflows; `npm audit --audit-level=high` gate in CI.

### Fixed
- `/health` reads a queue-free status snapshot instead of waiting behind
  a running chat; serve-only mode gets proper shutdown handlers.
- Hardcoded CDP fallback on port 9222 is gated behind
  `MUSE_CDP_FALLBACK=1` with a warning; `MUSE_CDP` must be loopback.
- Origin is asserted after every navigation (post-redirect), covering
  read paths as well as sends.
- `timings.last_change` clock mix-up (Date.now vs performance.now).
- OpenCode `sessionID` correlation is retained (bounded, diagnostics only).

## [0.2.0] — 2026-12-12

Hardening + OpenCode V2 optimization fork (based on upstream `6c00e8c`, MIT;
see NOTICE.md). Highlights over upstream:

### Added
- Atomic browser transactions: target resolution, send and reply collection
  run in one serialized queue entry (`onReady` inside the transaction), so
  concurrent requests can never cross into each other's chats.
- Startup error handling for the HTTP shim: a taken port (`EADDRINUSE`)
  degrades to MCP-only instead of crashing the whole server process.
- Authenticated shim: Bearer token (fail-closed when unconfigured),
  loopback `Host` allowlist, browser-origin allowlist (no wildcard CORS),
  JSON content-type enforcement, slim `/health` (service/version/readiness
  only, served from a queue-free snapshot).
- Origin checks on every navigation outcome, including post-redirect
  assertion on read paths; loopback-only validation for `MUSE_CDP`.
- Idempotency ledger (`Idempotency-Key` / MCP `operation_id`): same key +
  same request joins or replays, changed fingerprint conflicts, uncertain
  dispatches are never silently resent.
- Real stream capture: single-evaluate ticks backed by an in-page
  `MutationObserver` snapshot with direct-DOM fallback, plus `timings` /
  `pollStats` instrumentation on driver results.
- Real Muse usage parsed from the UI suffix and returned as token counts.
- Server `instructions`, `readOnlyHint` annotations, `MUSE_TOOLSET=core`
  slim registration, `MUSE_DEBUG_TIMINGS` gating for MCP output.
- OpenCode V2 example config (correct timeouts, `codemode`, split
  permissions), `ARCHITECTURE.md`, `SECURITY.md`, `docs/POLICY.md`,
  `NOTICE.md`, GitHub Actions CI, Dependabot.

### Changed
- Settle fast-path: stop-button disappearance + stable text settles in
  ~300ms instead of 1200/2500ms; condition-based composer fill and
  check-first send confirmation replace blind sleeps.
- `muse_read_chat` is budgeted (default 20 messages, ~12000 chars total,
  2000 chars per message, computed in-page); `muse_dump_dom` slices
  in-page with a 4000-char default.
- MCP chat results no longer duplicate the reply (`messages[]` stripped;
  timings stripped unless debugging).
- Hardcoded CDP fallback on port 9222 is gated behind
  `MUSE_CDP_FALLBACK=1` with a warning.
- Media downloads default to `downloads/` beside the Chrome profile
  (user-data area) instead of inside the repo checkout.
- Upgraded `zod` to `^4.6.7` (`npm audit` clean; single deduped copy).

### Fixed
- SSE streams no longer end without `finish_reason` on target errors
  (JSON 502 before dispatch instead); timeouts/approvals are never
  reported as a fake successful `stop`.
- `listChats`/`openChat` ensure the "Side chats" panel is open before
  reading rows (root cause of intermittent empty chat lists).
- Shim/CLI identity checks: CLI refuses unrelated listeners on the shim
  port and warns on version mismatch.

## [0.1.0] — upstream base (`6c00e8c`)

Initial MCP server + OpenAI-compatible shim driving a logged-in Chrome via
Playwright, with chat/session/media tools and a CLI. See upstream history
for details; this fork preserves that history and attribution.
