// Daytona v0's toolbox executes every command (executeCommand and shell
// sessions alike) via a hard-coded /usr/bin/bash — there is no shell
// option in the v0 SDK. The previous node:22-bookworm-slim image produced
// sandboxes where that path does not exist, so workspace preparation died
// with: fork/exec /usr/bin/bash: no such file or directory
// and bash could not be installed at runtime because the installer itself
// needs bash to run. Fix: build the sandbox image declaratively from the
// full (non-slim) Node image and bake bash + tools in at image-build time,
// guaranteeing /usr/bin/bash exists before any command runs.

export const WORKSPACE_IMAGE_REF = 'node:22-bookworm';

export const WORKSPACE_IMAGE_BUILD_COMMAND = [
  'apt-get update -qq',
  'DEBIAN_FRONTEND=noninteractive apt-get install -y -qq bash git python3 python3-pip python3-venv curl jq procps unzip zip build-essential ca-certificates',
  // Guarantee the exact path the Daytona toolbox execs, whatever the
  // base image's usrmerge layout.
  'ln -sf "$(command -v bash)" /usr/bin/bash',
  'test -x /usr/bin/bash',
  'mkdir -p /workspace',
  'rm -rf /var/lib/apt/lists/*'
].join(' && ');

// Runtime setup stays POSIX-sh compatible and only verifies/repairs; the
// image build above is what actually provides bash and the tools.
export const WORKSPACE_SETUP_COMMAND =
  'mkdir -p /workspace && ' +
  'if [ ! -x /usr/bin/bash ] && command -v bash >/dev/null 2>&1; then ln -sf "$(command -v bash)" /usr/bin/bash; fi && ' +
  "git config --global user.name 'AgentForge' && " +
  "git config --global user.email 'agentforge@users.noreply.github.com'";

export function buildWorkspaceImage(Image) {
  return Image.base(WORKSPACE_IMAGE_REF).runCommands(WORKSPACE_IMAGE_BUILD_COMMAND);
}

export function isMissingBashError(error) {
  const text = typeof error === 'string'
    ? error
    : `${error?.message || ''} ${error?.result || ''} ${error?.artifacts?.stdout || ''} ${error?.artifacts?.stderr || ''}`;
  return /fork\/exec\s+\/usr\/bin\/bash:\s*no such file/i.test(text)
    || /\/usr\/bin\/bash:\s*no such file/i.test(text);
}
