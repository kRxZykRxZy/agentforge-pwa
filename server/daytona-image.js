// Daytona v0's toolbox executes every command (executeCommand and shell
// sessions alike) via a hard-coded /usr/bin/bash — there is no shell
// option in the v0 SDK. The previous node:22-bookworm-slim image produced
// sandboxes where that path does not exist, so workspace preparation died
// with: fork/exec /usr/bin/bash: no such file or directory
// A declarative apt-get image build on top of the full image also failed
// (exit 1), so use the prebuilt full node:22-bookworm image as-is: it
// already ships bash (/usr/bin/bash), git, curl and build tools, and
// Daytona snapshots it directly with no build steps.

export const WORKSPACE_IMAGE_REF = 'node:22-bookworm';

// Runtime setup: bash exists in this image, so the toolbox can run this.
// Only installs anything if a tool is unexpectedly missing.
export const WORKSPACE_SETUP_COMMAND =
  'mkdir -p /workspace && ' +
  'if [ ! -x /usr/bin/bash ] && command -v bash >/dev/null 2>&1; then ln -sf "$(command -v bash)" /usr/bin/bash; fi && ' +
  'if ! command -v git >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then ' +
  'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq git python3 python3-pip python3-venv curl jq procps unzip zip; fi && ' +
  "git config --global user.name 'AgentForge' && " +
  "git config --global user.email 'agentforge@users.noreply.github.com'";

// Prebuilt public image reference; no declarative build / apt at build time.
export function buildWorkspaceImage() {
  return WORKSPACE_IMAGE_REF;
}

export function isMissingBashError(error) {
  const text = typeof error === 'string'
    ? error
    : `${error?.message || ''} ${error?.result || ''} ${error?.artifacts?.stdout || ''} ${error?.artifacts?.stderr || ''}`;
  return /fork\/exec\s+\/usr\/bin\/bash:\s*no such file/i.test(text)
    || /\/usr\/bin\/bash:\s*no such file/i.test(text);
}
