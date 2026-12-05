---
title: Claude connector (MCP + OAuth)
type: subsystem
created: 2026-12-05
updated: 2026-12-05
sources:
  - code: worker/mcp.js
  - code: worker/oauth.js
  - code: worker/index.js
  - code: migrations/0004_oauth.sql
verified_at: 64201f7
---

Dump is also a remote MCP server at `https://dump.bixjohnson.com/mcp`, added in claude.ai as a
custom connector. Claude (in the chat) does the thinking: "what should I do today", "plan my
afternoon around my calendar". The connector only reads and changes the list. How the rest fits
together: [[overview]].

## MCP (`worker/mcp.js`)

Hand-written JSON-RPC over Streamable HTTP: stateless, `POST` only, plain JSON replies, no
sessions and no SSE stream (`GET` is 405, notifications get 202). Tools: `get_list`, `add_items`,
`update_item`, `complete_item`, `delete_item`, `set_today_plan`. One prompt, `plan_my_day`. The
`initialize` reply carries `instructions` that tell Claude how Dump is meant to be used (few picks,
ask before dropping things, a due time = a push reminder).

> ⚠️ Tools never touch D1 directly. They call the app's own `/api` routes through `api()` in `worker/index.js` (a synthetic Request into `route()`), so smart dates, `reminded_at` resets, `INSERT OR IGNORE` adds and the `kind = 'todo'` rules all apply unchanged. Keep new tools on that path.

> ⚠️ `set_today_plan` writes `settings.last_pick` through `POST /api/pick/set`, the same value the app's Prioritize button writes. The app shows it only while `pick.at` is today, and ids are checked to be open to-dos on both sides. Never trust an id from the model.

`add_items` runs `/smart` after an add only while a to-do still lacks a date or size, so a passed
`due`/`size` is never overwritten (same rule as the app). `update_item` with `pushed_back_until`
also moves an earlier deadline to that day, keeping its time, like the app's Push back.

## Login (`worker/oauth.js`)

claude.ai custom connectors log in with OAuth, so the Worker is its own tiny authorization server:
protected-resource and authorization-server metadata under `/.well-known/`, dynamic client
registration at `/register`, `/authorize` (a page asking for the Dump key) and `/token`
(authorization code with PKCE S256, refresh tokens). Tables in `migrations/0004_oauth.sql`.

> ⚠️ Only SHA-256 hashes of codes and tokens are stored. Codes are deleted on first use, even a failed one, and refresh tokens rotate on every use.

> ⚠️ Each code and token carries `key_fp`, a fingerprint of the `AUTH_TOKEN` it was granted under, checked on every request. Changing `AUTH_TOKEN` therefore signs every connector out too. The fingerprint is a hash prefix, never the key.

> ⚠️ `/authorize` only redirects to a `redirect_uri` registered for that client, and registration only takes https (or http on localhost). Don't loosen either: the page's redirect carries the code.

> ⚠️ Connector access tokens only open `/mcp`. The app's `/api/*` still needs `AUTH_TOKEN` itself, and `AUTH_TOKEN` does not open `/mcp`.

> ⚠️ `safeTz(undefined)` returns `undefined`, not `'UTC'` (Intl accepts a missing zone). The MCP context falls back to `'UTC'` itself; use `settings.tz`, which the app sets on every load.
