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

Daytona is the v0 platform at daytona.io (`https://app.daytona.io/api`, SDK `v0` namespace) — a daytona.com (v2) key will not work. The SDK creates one named persistent sandbox per Agent/Persistent conversation from a declarative image based on `node:22-bookworm` with Bash, Git, Python 3, curl, jq and build tools baked in at image-build time (Daytona v0's toolbox execs `/usr/bin/bash`, which the slim image lacked; older bashless sandboxes are replaced automatically).

FreeInference requests go through an in-memory FIFO queue (`server/freeinference-queue.js`): strictly one concurrent request, arrival order, with queue-wait and execution timeouts and cancellation. Queue stats are on `GET /api/status` as `freeInferenceQueue`. Subsequent turns resume the same sandbox.
