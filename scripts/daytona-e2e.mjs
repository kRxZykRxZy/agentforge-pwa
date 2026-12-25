// End-to-end Daytona v0 (daytona.io) smoke test:
// create sandbox from the production workspace image -> executeCommand ->
// shell session -> file upload/download -> delete.
// Usage: DAYTONA_API_KEY=<key> node scripts/daytona-e2e.mjs
// The key is read from the environment only and is never printed.
import { Daytona } from '@daytona/sdk';
import { Image } from '@daytona/sdk/v0';
import { buildWorkspaceImage } from '../server/daytona-image.js';
import { normalizeDaytonaApiKey } from '../server/daytona-auth.js';

const apiKey = normalizeDaytonaApiKey(process.env.DAYTONA_API_KEY);
if (!apiKey) {
  console.error('DAYTONA_API_KEY is not set in the environment.');
  process.exit(2);
}

const daytona = new Daytona({ apiKey }).v0;
const name = `agentforge-e2e-${Date.now().toString(36)}`;
let sandbox;
try {
  console.log(`Creating sandbox ${name} (image build may take a few minutes)...`);
  sandbox = await daytona.create({
    name,
    image: buildWorkspaceImage(Image),
    language: 'typescript',
    resources: { cpu: 2, memory: 4, disk: 10 },
    labels: { app: 'agentforge', purpose: 'e2e' },
    autoStopInterval: 0,
    autoArchiveInterval: 0,
    autoDeleteInterval: -1
  }, { timeout: 900 });
  console.log('Created:', sandbox.id, sandbox.state);
  if (sandbox.state !== 'started') await sandbox.waitUntilStarted(300);

  const bash = await sandbox.process.executeCommand(
    'ls -l /usr/bin/bash && /usr/bin/bash --version | head -1 && node --version && python3 --version && git --version',
    '/workspace', undefined, 120
  );
  console.log('executeCommand exit:', bash.exitCode);
  console.log(bash.result || bash.artifacts?.stdout || '');
  if (bash.exitCode !== 0) throw new Error('executeCommand failed');

  await sandbox.process.createSession('agentforge-shell');
  const session = await sandbox.process.executeSessionCommand('agentforge-shell', {
    command: 'cd /workspace && echo session-ok && pwd'
  }, 60);
  console.log('executeSessionCommand exit:', session.exitCode, (session.stdout || session.output || '').trim());
  if (session.exitCode !== 0) throw new Error('executeSessionCommand failed');

  await sandbox.fs.uploadFile(Buffer.from('agentforge-e2e\n', 'utf8'), '/workspace/e2e.txt');
  const downloaded = (await sandbox.fs.downloadFile('/workspace/e2e.txt')).toString('utf8');
  console.log('file round-trip:', JSON.stringify(downloaded));
  if (downloaded !== 'agentforge-e2e\n') throw new Error('file round-trip mismatch');

  console.log('DAYTONA E2E PASS');
} finally {
  if (sandbox) {
    try {
      await sandbox.delete(180, true);
      console.log('Sandbox deleted.');
    } catch (error) {
      console.error('Sandbox delete failed (delete manually):', sandbox.id, error?.message || error);
    }
  }
}
