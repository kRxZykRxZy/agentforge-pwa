# AgentForge PWA

AgentForge is a mobile-friendly AI workspace with Chat, Agent and Persistent modes.

## Runtime

- Node.js 22 backend and Vite/React frontend.
- Chat mode does not provision a workspace.
- Every Agent or Persistent conversation owns one persistent Daytona Linux sandbox.
- Each sandbox is configured for **2 vCPU, 4 GiB RAM and 20 GiB disk**.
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

The Daytona SDK imports the public `node:22-bookworm-slim` image once, then creates one named persistent sandbox per Agent/Persistent conversation. The first sandbox boot installs Bash, Git, Python 3, curl, jq and build tools. Subsequent turns resume the same sandbox.
