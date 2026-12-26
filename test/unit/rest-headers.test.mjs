import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APP_VERSION,
  APP_RELEASE_VERSION,
  APP_BUILD,
  buildHeaders,
  mergeHeadersCaseInsensitive,
} from '../../lib/rest.js';

test('rest.js uses updated QwenWork desktop version constants', () => {
  assert.equal(APP_VERSION, '2.9.1');
  assert.equal(APP_BUILD, '26122201');
  assert.equal(APP_RELEASE_VERSION, '2.9.1-26122201');
});

test('buildHeaders sets x-request-id and version headers', () => {
  const h = buildHeaders('tok-test', 'win32', 'x64', 'req-123');
  assert.equal(h['x-request-id'], 'req-123');
  assert.equal(h['x-qwenwork-version'], '2.9.1');
  assert.equal(h['x-qwenwork-build'], '26122201');
  assert.equal(h.authorization, 'Bearer tok-test');
});

test('mergeHeadersCaseInsensitive deduplicates case-variant keys (last layer wins)', () => {
  const merged = mergeHeadersCaseInsensitive(
    { authorization: 'Bearer old', 'x-request-id': 'r1', Accept: 'application/json' },
    { Authorization: 'Bearer new', 'X-Request-Id': 'r2', 'X-Extra': null },
  );
  assert.deepEqual(merged, {
    Accept: 'application/json',
    Authorization: 'Bearer new',
    'X-Request-Id': 'r2',
  });
});
