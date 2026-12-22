import assert from 'node:assert/strict';
import test from 'node:test';

import { _validateVips } from '../src/config/vips.js';

test('VIP validation reports the index and field for malformed entries', () => {
  const result = _validateVips([
    { name: 'Good', nicks: [], email: 'good@example.invalid', wa: '1@c.us' },
    { name: 'Bad', nicks: ['ok', 7], email: null, wa: '2@c.us', admin: 'yes' },
    null
  ]);

  assert.equal(result.ok, false);
  assert.deepEqual(result.vips, []);
  assert.match(result.errors[0], /vips\[1\].*nicks.*email.*admin/);
  assert.match(result.errors[1], /vips\[2\].*object/);
});

test('VIP validation accepts the complete roster shape', () => {
  const result = _validateVips([
    { name: 'Good', nicks: ['g'], email: 'good@example.invalid', wa: '1@c.us', admin: true }
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.vips.length, 1);
});
