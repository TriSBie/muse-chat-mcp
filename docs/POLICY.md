# Use and distribution policy

This is an unofficial browser-automation bridge, not an official Muse or Meta
API, SDK or supported integration. Use only your **own** account and data, or an
account whose owner has explicitly authorized you and whose applicable terms
permit the use. Do not borrow/share sessions, pool accounts, resell account
access, evade quota/rate limits or automate unauthorized actions.

Browser automation may conflict with current Muse/Meta Terms of Service even
when using your own account. Access can be restricted or an account suspended or
closed. This project cannot promise compliance, continued access, model quality
or immunity from enforcement. Check the terms and your organization's rules
before use, and review them again before distribution. **This is not legal
advice. Obtain qualified legal review before broad release or commercial use.**

## Consent and human approval

Keep human approval for state-changing actions: sending prompts or local files,
creating/switching threads, downloading files, logging in/out or closing an owned
browser. In OpenCode the supplied example asks for all `muse_*` calls. A provider
completion itself sends to Muse and is not gated by MCP tool permissions: enable
the provider only for workflows in which the user has consented to each send.
Muse can browse or take actions inside its own environment; a prompt rule is not
a technical sandbox. Never auto-approve an in-app approval stack. Stop, explain
what is requested and ask the account owner to inspect/approve in the browser.

Prompt-injected tools are opt-in, decision-only suggestions for a host to review;
they are not native, verified function calls. The host must separately validate
arguments and obtain authorization before executing any side effect.

## Private data

Do not share cookies, profiles, access tokens, signed URLs, CDP access or raw HAR
captures. Do not ask contributors to upload traffic exported with sensitive data.
Use sanitized, local analysis and synthetic/mock reproductions. Prompts, files,
thread contents and media may be transmitted to the account's upstream service;
apply its privacy/retention terms and your organization's data policy. See
[SECURITY.md](../SECURITY.md) for handling suspected session exposure.

## Attribution and trademarks

The upstream copyright and MIT notice remain intact; see [LICENSE](../LICENSE)
and [NOTICE.md](../NOTICE.md). Muse, Meta, Hatch, Chrome, OpenCode and other names
and marks belong to their respective owners. Their use is descriptive only and
does not imply affiliation, sponsorship, endorsement or permission to use a logo
or mark in a release. This fork does not speak for the upstream author or those
organizations. Evaluate trademark and distribution requirements with counsel.
