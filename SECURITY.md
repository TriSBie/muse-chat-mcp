# Security

## Reporting a vulnerability privately

Do not file cookies, tokens, HARs, private thread URLs or account data in a public
issue. For upstream issues, use GitHub's **Report a vulnerability** / private
advisory flow on the upstream repository if available. This local fork has no
published security mailbox yet: arrange a private channel with its maintainer
before sharing details. If no private channel is available, withhold exploit
details and request one with a sanitized description. A real fork contact must
be set before broad release; do not assume the upstream author supports this fork.

Include affected revision, Node/OS, sanitized reproduction steps using a fake
driver where possible, expected/observed behavior and impact. Never attach a
live profile or raw capture. No response-time or support SLA is promised.

## Token and browser authority

- Set a random `MUSE_SHIM_TOKEN` of 32–1024 printable non-space characters on the
  bridge and its clients. Store it in an environment/secret manager, not a checked
  in config. Rotate it by replacing the environment value and restarting **your
  bridge** in a planned window; active processes keep their startup token.
- Without a token, MCP still runs but the HTTP shim is disabled with a warning.
  `--serve-only` fails. `MUSE_SHIM_PORT=0` is the preferred MCP-only configuration.
- `MUSE_SHIM_ALLOW_INSECURE=1` intentionally bypasses HTTP authentication and
  permits remote bind, with a warning. It is for isolated tests/dev, never a
  safe way to expose a logged-in profile. Host validation remains loopback.
- By default HTTP binds `127.0.0.1`, accepts loopback Host only, rejects browser
  Origins, requires JSON POST and authenticates health/models/reads/sends alike.
  `MUSE_SHIM_ORIGINS` can allow exact comma-separated browser origins; each still
  needs the Bearer token. A browser preflight exposes no session data.
- A token is broad local account authority, **not** a per-chat ACL. Its holder
  can upload readable local paths, send prompts, read transcripts and download
  media. Do not distribute it, proxy this bridge to strangers or treat CORS as
  authentication. HTTPS attachments can still access HTTPS hosts reachable by
  this machine; this is not an untrusted URL-fetch sandbox.
- MCP stdio uses local host permissions instead of HTTP authentication. Keep
  OpenCode `muse_*` at `ask`, especially state-changing sends, new/open chat,
  downloads, login and close. Untrusted model output must not authorize actions.

## Profile and diagnostics

Profile resolution: explicit `MUSE_PROFILE_DIR`, existing legacy
`<repo>/.muse-profile`, then `%LOCALAPPDATA%/muse-chat-mcp/profile` on Windows or
`${XDG_DATA_HOME:-~/.local/share}/muse-chat-mcp/profile` elsewhere. No automatic
migration or deletion occurs. Restrict the directory to your OS account; it
contains live session credentials. Do not share profiles, expose a CDP debugger,
or run multiple bridges against one profile/page. CDP close disconnects only.

`/health` returns only `ok`, `service`, `version`, `loggedIn`, `composerReady` and
`browserRunning`, after auth. The CLI checks `service: "muse-chat-mcp"` before
reuse, refuses unknown responders and never follows HTTP redirects with prompts.
Service identity is a sanity check, not cryptographic server authentication.

Logs do not include raw target strings or prompts, only aliases/counts/lengths.
URL credentials/query/fragment are redacted in errors. Explicit MCP status,
transcript, media and DOM diagnostics can still contain sensitive data: inspect
locally and redact manually before sharing. Downloaded files are ignored by Git
and excluded from the npm package, but may contain private content or unsafe data.

Prefer sanitized captures. Analyze any necessary authenticated traffic **locally**
with tools you control; never upload raw HARs/cookies/tokens to coding agents,
chats or public trackers. If exposure is suspected, terminate/revoke active
sessions through the account's security settings, sign in again to establish a
new session, rotate the shim token and review Git history/logs/backups. Removing
a local file does not revoke a copied session.

## Verification scope

CI runs syntax checks, mock/fake-browser regression tests and npm packaging on
Node 18/20/22. It does not log into Muse, validate current DOM selectors, bypass
approvals or make claims about production availability. The queue and in-memory
ledger do not protect against separate processes, restarts or upstream actions
executed before an uncertain timeout. See [ARCHITECTURE.md](ARCHITECTURE.md) and
[docs/POLICY.md](docs/POLICY.md).
