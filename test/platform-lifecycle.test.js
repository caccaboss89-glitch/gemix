import assert from 'node:assert/strict';
import test from 'node:test';

import { withPromiseTimeout } from '../src/utils/promiseTimeout.js';

test('promise timeout settles even when the underlying lifecycle call never does', async () => {
  await assert.rejects(
    withPromiseTimeout(new Promise(() => {}), 10, 'stuck lifecycle'),
    error => error.code === 'ETIMEOUT'
  );
});
