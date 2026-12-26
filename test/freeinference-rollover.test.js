import test from 'node:test';
import assert from 'node:assert/strict';
import {
  freeInferenceKeys, activeKeyIndex, isRolloverError, rolloverKey,
  freeInferenceAccountStatus, resetKeyRollover
} from '../server/freeinference-keys.js';

const env = { FREEINFERENCE_API_KEY: 'key-one', FREEINFERENCE_API_KEY_2: 'key-two' };

test('keys collected in account order, placeholders dropped, deduped', () => {
  assert.deepEqual(freeInferenceKeys(env), ['key-one', 'key-two']);
  assert.deepEqual(freeInferenceKeys({ FREEINFERENCE_API_KEY: 'replace-me' }), []);
  assert.deepEqual(freeInferenceKeys({ FREEINFERENCE_API_KEYS: 'a,b,a' }), ['a', 'b']);
});

test('quota error rolls over to second account and status stays masked', () => {
  resetKeyRollover();
  const keys = freeInferenceKeys(env);
  assert.equal(activeKeyIndex(keys), 0);
  const error = Object.assign(new Error('quota exceeded'), { status: 402 });
  assert.equal(isRolloverError(error), true);
  assert.equal(rolloverKey(0, error, keys), 1);
  const status = freeInferenceAccountStatus(env);
  assert.equal(status.configured, 2);
  assert.equal(status.activeAccount, 2);
  assert.equal(status.accounts[0].coolingDownUntil !== null, true);
  assert.equal(JSON.stringify(status).includes('key-one'), false);
  resetKeyRollover();
});

test('non-rollover errors and single key do not roll over', () => {
  resetKeyRollover();
  assert.equal(isRolloverError(Object.assign(new Error('bad request'), { status: 400 })), false);
  assert.equal(rolloverKey(0, new Error('quota'), ['only']), -1);
});
