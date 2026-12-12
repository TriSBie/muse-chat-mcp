# Architecture

## One process, one browser queue

```text
OpenCode V2 / another MCP host
    | MCP stdio (trusted local process; host permissions ask)
    v
muse-server.mjs ---- optional HTTP shim in the SAME process
    |                         ^
    |                         | OpenCode provider / CLI
    |                         | Bearer + loopback Host + optional Origin allowlist
    |                         | JSON / SSE
    +-------> MuseDriver <---- muse-openai-shim.mjs
                 | operation ledger -> one _serial queue
                 | resolve target -> prepare -> ready -> dispatch -> collect
                 v
        Playwright / installed Chrome
                 | dedicated user profile (cookies and account authority)
                 v
             https://muse.ai
```

MCP and HTTP must share the same driver instance. Separate processes do not share
a queue or ledger; do not point two running bridge processes at the same profile
or CDP page. Public reads, status/login, close, target selection and sends are
serialized. Private helpers are used inside a transaction to avoid recursively
entering `_serial` (which would deadlock).

`chat` and `chatStream` resolve their target, prepare attachments/composer, send
once and collect replies inside **one queue entry**. `newThread` takes precedence
over `chat`. The `onReady` callback is invoked inside that transaction, after
target/file validation and before dispatch; the shim writes SSE headers only at
that point. It does not call public `openChat` before `chat`. Targeted transcript
reads are also atomic (`readChat(max, {chat})`).

Chrome launched by this project is owned by the driver. CDP-attached Chrome is
not owned: closing the driver disconnects the Playwright connection only, never
terminates the user's browser. No new transport is implemented in this fork.

## Context contract

Muse threads are stateful. The shim combines system/developer text with only the
latest user or tool-result text, separated by blank lines. It never adds roleplay
markers or a synthetic conversation wrapper. Earlier assistant/user messages are
not replayed. Attachments come from the latest user/tool turn plus explicit
top-level `files`, not old turns. Direct MCP prompts remain verbatim.

Omitting `chat` continues the **currently selected** thread, not necessarily Main
chat. Queueing prevents interleaving inside an operation; it does not isolate
unrelated clients using the implicit current thread. Prefer an explicit thread
URL for reproducible routing. A new thread is best-effort UI automation, not a
guarantee of stateless context. Model IDs are accepted aliases only; they do not
change Muse's UI model. Prompt tools are disabled unless explicitly opted in and
are decision-only, not native execution.

## Operation ledger

`Idempotency-Key` (HTTP) and `operation_id` (MCP `muse_chat`) address the same
driver-level ledger. A non-empty key up to 256 characters is paired with SHA-256
of prompt, effective target/new-thread setting, model alias and file descriptors
plus local/buffer content digests. Remote files use their URL identity, not a
fresh fetch of mutable remote content. Use immutable URLs or buffer/local files
when content identity matters. System/developer and opted-in tool schemas are
already part of the prompt fingerprint.

Same key/fingerprint joins the pending promise, including after dispatch, or
replays its result/error. A different fingerprint returns 409. Pending entries
do not expire; settled entries expire after five minutes and are pruned on the
next keyed request. At 1,000 retained entries, new keys receive 503 rather than
evicting uncertain sends. The dispatched state is recorded **before** Enter.
There is no second send action when UI confirmation is ambiguous.

The ledger holds cumulative stable text so another streaming subscriber can
join/replay without sending again. A subscriber disconnect does not cancel the
shared operation. With no key, identical content is deliberately **not** deduped.
Keys and results are process-memory only, not durable across restart, TTL expiry
or separate processes. Timed-out/approval/error results are replayed as failures,
not re-executed. This is retry protection, not an exactly-once upstream guarantee.

## Trust boundary

- MCP stdio inherits the local host's trust; OpenCode must ask for `muse_*`
  permissions. HTTP tokens do not authorize or constrain stdio calls.
- HTTP is optional and fails closed without a valid `MUSE_SHIM_TOKEN`, except an
  explicit, loudly warned insecure development mode. Host must be loopback even
  in insecure mode. Non-loopback binding additionally needs that escape hatch.
- Tokens are checked with fixed-length SHA-256 digests and `timingSafeEqual` on
  every data route. Allowed-origin OPTIONS requests expose CORS metadata only,
  without authentication (browser preflights do not carry Bearer credentials).
  Actual cross-origin requests still require the token. No CORS wildcard exists.
- Target URLs must be HTTPS `/thread/<id>` on the parsed `MUSE_URL` origin.
  Attachment URLs and redirects must remain HTTPS; local paths/buffers remain
  intentionally powerful. Token holders can send local files, read private
  threads and download media: never expose this as a multi-user public service.
- `/health` discloses only service/version and readiness booleans. Chat logs use
  target length, not the target string. Errors redact URL credentials, queries
  and fragments; transcripts/media/DOM are still sensitive explicit outputs.

## Failure modes

| Stage | HTTP behavior / recovery |
| --- | --- |
| Auth / Host / Origin / JSON Content-Type | 401 / 403 / 415; no browser call |
| Unknown model alias | 404 `model_not_found`; no browser call |
| Target, attachment or preparation failure | JSON error before SSE headers (normally 502) |
| Same key, changed request | 409 `idempotency_conflict`; no new send |
| Timeout / human approval / assistant error | Non-stream 504 / 409 / 502, even with partial text |
| Failure after SSE headers | `event: error` + structured error JSON then close; no fake `stop` or `[DONE]` |
| Unconfirmed send | Do not retry with a new key; inspect thread, since Enter may have reached Muse |
| UI selector change / flaky sidebar | Inspect locally with diagnostic tools; do not infer new selectors without DOM evidence |
| Process crash / profile lock | No durable ledger; inspect thread before retrying; never delete profile to fix a lock |

Normal SSE emits only stable, monotonically growing text, then one terminal
`finish_reason` and `[DONE]`. UI rewrites cannot be retracted from append-only SSE;
therefore a final rewritten answer can differ from text already emitted. Token
counts are parsed before removing the UI usage suffix. Rounded UI `k`/`m` counts
are not a billing record; unparseable usage falls back to length/4 estimates.

## Transport roadmap

Keep browser automation as the supported fallback. A future official API adapter
would need the same target/context, operation and terminal-state contracts.
Direct encrypted transport research is not a release promise and must first
pass authorization, ToS/legal and account-safety review. No credential extraction
or distribution of authenticated captures is part of this roadmap.
