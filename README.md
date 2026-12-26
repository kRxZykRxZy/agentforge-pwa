# AgentForge PWA

AgentForge is a mobile-friendly AI workspace with Chat, Agent and Persistent modes.

## Runtime

- Node.js 22 backend and Vite/React frontend.
- Chat mode does not provision a workspace.
- Every Agent or Persistent conversation owns one persistent Daytona Linux sandbox.
- Each sandbox is configured for **2 vCPU, 4 GiB RAM and 10 GiB disk**.
- The sandbox filesystem, running processes and Bash session are preserved with Daytona pause/resume. A completed run pauses its sandbox; the next message resumes that same sandbox and continues in the existing workspace.
- Subagents share their parent conversation's sandbox and shell. Subagents cannot create nested subagents.
- The backend stores the Daytona sandbox and session IDs in SQLite. Database snapshots are synchronised to private Supabase Storage so those IDs survive backend redeploys.

## Required server environment

- `FREEINFERENCE_API_KEY`
- `DAYTONA_API_KEY`
- `APP_PASSWORD` and `SESSION_SECRET` for a public deployment
- `SUPABASE_STATE_ENDPOINT` and `AGENTFORGE_INTERNAL_KEY` for durable database snapshots

Never expose these values in browser-side `VITE_*` variables.

## Development

```bash
npm install
npm run dev
npm run check
```

Daytona is the v0 platform at daytona.io (`https://app.daytona.io/api`, SDK `v0` namespace) — a daytona.com (v2) key will not work. The SDK creates one named persistent sandbox per Agent/Persistent conversation from the prebuilt full `node:22-bookworm` image, which ships Bash, Git and build tools (Daytona v0's toolbox execs `/usr/bin/bash`, which the slim image lacked; older bashless sandboxes are replaced automatically).

FreeInference requests go through an in-memory FIFO queue (`server/freeinference-queue.js`): strictly one concurrent request, arrival order, with queue-wait and execution timeouts and cancellation. Queue stats are on `GET /api/status` as `freeInferenceQueue`. Subsequent turns resume the same sandbox.

## Cloudflare Workers (production)

Live: https://agentforge-pwa.londonhussein1992.workers.dev

Single Durable Object (`AgentForge`, SQLite) holds state, the FreeInference
FIFO queue and background/persistent runs (alarm watchdog); static PWA is
embedded (or Workers Static Assets under wrangler). Durable state snapshots
to Supabase (`kind=db-json` via the `agentforge-state` Edge Function) and
restores into an empty Durable Object.

Deploy: `npm run cf:deploy` (needs wrangler login / Cloudflare API token).
Secrets (`wrangler secret put <NAME>`): FREEINFERENCE_API_KEY,
FREEINFERENCE_API_KEY_2 (second account, automatic rollover on
quota/auth/rate-limit), DAYTONA_API_KEY, APP_PASSWORD, SESSION_SECRET,
SUPABASE_STATE_ENDPOINT, AGENTFORGE_INTERNAL_KEY, plus integration tokens
(GITHUB_TOKEN, CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID,
SUPABASE_ACCESS_TOKEN, SUPABASE_PROJECT_REF, RENDER_API_KEY).

## Auth: GitHub OAuth login + Cloudflare OAuth account control

Password login is replaced by GitHub OAuth, allowlisted to
`GITHUB_ALLOWED_LOGIN` (default `kRxZykRxZy`). Setup, in order (do this
before deploying, or you will be locked out):

1. GitHub > Settings > Developer settings > OAuth Apps > New OAuth App.
   Homepage `https://agentforge-pwa.londonhussein1992.workers.dev`,
   callback `https://agentforge-pwa.londonhussein1992.workers.dev/api/auth/github/callback`.
2. `wrangler secret put GITHUB_OAUTH_CLIENT_ID` and
   `wrangler secret put GITHUB_OAUTH_CLIENT_SECRET`.
3. Deploy (`npm run cf:deploy`), open the site, Sign in with GitHub.
   Other GitHub accounts get 403. Existing password sessions are invalid.
   Emergency local recovery only: `ALLOW_LEGACY_PASSWORD_LOGIN=true` +
   `APP_PASSWORD` (ignored while GitHub OAuth is configured).

Cloudflare OAuth lets the agent control the Cloudflare account (preferred
over a static API token; token remains the fallback):

1. Cloudflare dashboard > Manage Account > OAuth clients > Create client
   (private, authorization-code, `client_secret_basic`), redirect
   `https://agentforge-pwa.londonhussein1992.workers.dev/api/auth/cloudflare/callback`,
   scopes: `offline_access`, `user-details.read`, `account-settings.read`,
   `workers-scripts.write`, `workers-kv-storage.write`, `workers-r2.write`,
   `workers-d1.write`, `pages.write`, `zone.read`, `dns.write`
   (override with `CLOUDFLARE_OAUTH_SCOPES`).
2. `wrangler secret put CLOUDFLARE_OAUTH_CLIENT_ID` / `..._CLIENT_SECRET`.
3. In AgentForge: Tools > Cloudflare > Connect Cloudflare OAuth, consent.
   Access/refresh tokens are stored encrypted (Supabase state), refreshed
   automatically, and used by `cloudflare_pages_api` + `cloudflare_deploy`.

## Reasoning effort + executor cycle budget

Picker: none/minimal/low/medium/high/xhigh/max, sent as FreeInference
`reasoning_effort` (none is explicit), with output budget scaling
4k-16k tokens and automatic downgrade if a model rejects a level.
Persistent executor cycles default to 120 tool calls
(`PERSISTENT_EXECUTOR_TOOL_CALLS`), agent 60, subagent 30, no forced wait
between cycles (`PERSISTENT_REVIEW_INTERVAL_SECONDS=0`), FreeInference
request timeout 15 min, queue execution timeout 20 min.
