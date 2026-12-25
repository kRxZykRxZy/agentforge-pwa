import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAnnouncementOnly, classifyNoToolResponse, proseSimilarity,
  concreteDirective, correctiveNudge, isConcreteInstruction,
  extractConcreteTarget, MAX_PROSE_CYCLES
} from '../server/prose-loop.js';

test('detects announcement-only replies', () => {
  assert.equal(isAnnouncementOnly("I'll create the backend API and database schema now."), true);
  assert.equal(isAnnouncementOnly('Let me inspect the workspace and then build the frontend.'), true);
  assert.equal(isAnnouncementOnly('Now I will implement authentication and run the tests.'), true);
  assert.equal(isAnnouncementOnly('Starting by scaffolding the project structure.'), true);
  assert.equal(isAnnouncementOnly(''), true);
});

test('does not flag genuine final summaries', () => {
  assert.equal(isAnnouncementOnly('Done. Created server/index.js and src/App.tsx; npm test passed with exit code 0. Remaining caveat: email sending is mocked.'), false);
  assert.equal(isAnnouncementOnly('The bug was a stale session ID. Fixed it and verified the shell command now returns output.'), false);
  assert.equal(isAnnouncementOnly('42'), false);
});

test('short announcement after past work is still stuck', () => {
  const verdict = classifyNoToolResponse('Tests passed. Now I will build the billing pages.', '');
  assert.equal(verdict.stuck, true);
  assert.equal(verdict.reason, 'announcement_only');
});

test('detects repeated announcements across cycles', () => {
  const first = "I'll now create the RentFlow backend with properties, tenants and rent payments.";
  const again = "I'll now create the RentFlow backend with properties, tenants and payments.";
  assert.ok(proseSimilarity(first, again) >= 0.55);
  const verdict = classifyNoToolResponse(again, first);
  assert.equal(verdict.repeated, true);
  assert.equal(verdict.stuck, true);
  assert.equal(verdict.reason, 'repeated_announcement');
});

test('unrelated final after announcement is not stuck', () => {
  const verdict = classifyNoToolResponse(
    'Completed: wrote server/routes.js, ran npm test, all 12 tests passed.',
    "I'll create the backend now."
  );
  assert.equal(verdict.stuck, false);
});

test('concreteDirective names exact first tool call and file from findings', () => {
  const directive = concreteDirective({
    review: {
      findings: ['server/billing.js is missing plan limits'],
      next_instruction: 'Continue improving billing.'
    },
    todos: [{ title: 'Billing limits', status: 'pending' }]
  });
  assert.match(directive, /MANDATORY FIRST TOOL CALL: read_file path="server\/billing\.js"/);
  assert.match(directive, /MUST be a tool call, not prose/);
});

test('concreteDirective falls back to exact shell command when no file known', () => {
  const directive = concreteDirective({
    review: { findings: [], next_instruction: 'Keep going.' },
    proseCycles: 1,
    lastAnnouncement: "I'll build the app now."
  });
  assert.match(directive, /PROSE LOOP DETECTED \(1 announcement-only cycle\)/);
  assert.match(directive, /shell_exec command="pwd; ls -la;/);
  assert.match(directive, /write_file \(name the exact path\)/);
});

test('concrete supervisor instruction is preserved with forced start', () => {
  const instruction = 'FIRST TOOL CALL: write_file path="src/App.tsx" with the inbox UI; then shell_exec command="npm run build".';
  assert.equal(isConcreteInstruction(instruction), true);
  const directive = concreteDirective({ review: { findings: [], next_instruction: instruction } });
  assert.match(directive, /src\/App\.tsx/);
  assert.match(directive, /MUST start with that tool call/);
});

test('correctiveNudge targets the announced file', () => {
  assert.equal(extractConcreteTarget("I'll edit server/agent.js next."), 'server/agent.js');
  const nudge = correctiveNudge({ content: "I'll edit server/agent.js next.", reason: 'announcement_only', attempt: 1 });
  assert.match(nudge, /read_file path="server\/agent\.js"/);
  assert.match(nudge, /MUST contain a tool call/);
});

test('prose cycle cap stops wasting cycles', () => {
  assert.equal(MAX_PROSE_CYCLES, 3);
});
