// Daytona v0's toolbox executes every command via /usr/bin/bash.
// Workspace preparation died with:
//   fork/exec /usr/bin/bash: no such file or directory
// Root cause was NOT a missing bash (Debian node images ship it): the
// setup command ran with cwd=/workspace, which does not exist in a fresh
// custom-image sandbox, and Go's exec reports a missing working
// directory as "fork/exec <binary>: no such file or directory".
// Replacing the sandbox could never fix that — every fresh sandbox
// lacks /workspace. Setup must run from '/' and create /workspace first.
// A declarative apt-get image build also failed (exit 1), so use the
// prebuilt full node:22-bookworm image as-is (bash, git, curl, build
// tools); Daytona snapshots it directly with no build steps.

export const WORKSPACE_IMAGE_REF = 'node:22-bookworm';

// Runtime setup: bash exists in this image, so the toolbox can run this.
// Only installs anything if a tool is unexpectedly missing.
export const WORKSPACE_SETUP_COMMAND =
  'mkdir -p /workspace && ' +
  'if [ ! -x /usr/bin/bash ] && command -v bash >/dev/null 2>&1; then ln -sf "$(command -v bash)" /usr/bin/bash; fi && ' +
  'if ! command -v git >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then ' +
  '(apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git python3 python3-pip python3-venv curl jq procps unzip zip) || echo "warning: optional tool install failed"; fi; ' +
  "HOME=/root git config --global user.name 'AgentForge' || true; " +
  "HOME=/root git config --global user.email 'agentforge@users.noreply.github.com' || true";

// Prebuilt public image reference; no declarative build / apt at build time.
export function buildWorkspaceImage() {
  return WORKSPACE_IMAGE_REF;
}

export function isMissingBashError(error) {
  // SDK/toolbox errors nest the fork/exec text in different places
  // (message, result, artifacts, response body); check them all so the
  // bashless-sandbox replacement always triggers.
  const text = typeof error === 'string'
    ? error
    : [
      error?.message, error?.result,
      error?.artifacts?.stdout, error?.artifacts?.stderr,
      error?.response?.data?.message, error?.response?.data?.error,
      error?.data?.message, error?.cause?.message
    ].filter(Boolean).join(' ');
  return /fork\/exec\s+\/usr\/bin\/bash:\s*no such file/i.test(text)
    || /\/usr\/bin\/bash:\s*no such file/i.test(text);
}

// Truncate + redact a setup/toolbox error detail before logging it, so
// Render logs show the underlying message without leaking credentials.
export function safeDaytonaDetail(value, maxLength = 500) {
  return String(value || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|dtn|daytona)[-_][A-Za-z0-9._-]{8,}\b/gi, '[redacted]')
    .replace(/([?&](?:token|key|api_key)=)[^&\s]+/gi, '$1[redacted]')
    .slice(0, maxLength);
}
