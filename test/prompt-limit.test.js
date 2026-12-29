import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs';
test('no prompt character limit',()=>{for(const f of ['server/index.js','worker/app.js','src/App.tsx']){const s=fs.readFileSync(f,'utf8');assert.doesNotMatch(s,/Prompt exceeds 30,000|Follow-up is too long|prompt\.length > (?:20000|30000)/);}});
