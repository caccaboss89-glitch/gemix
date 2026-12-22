import assert from 'node:assert/strict';
import test from 'node:test';

import { projectionStorageName } from '../src/tools/sentMessagesPresentation.js';

test('sent-message projection names are stable and isolate equal display names', () => {
  const first = projectionStorageName(
    { id: 'message-a' },
    { originalName: 'report.pdf', storedFile: 'one_report.pdf' }
  );
  const repeated = projectionStorageName(
    { id: 'message-a' },
    { originalName: 'report.pdf', storedFile: 'one_report.pdf' }
  );
  const second = projectionStorageName(
    { id: 'message-b' },
    { originalName: 'report.pdf', storedFile: 'two_report.pdf' }
  );

  assert.equal(first, repeated);
  assert.notEqual(first, second);
  assert.match(first, /report\.pdf$/);
});

test('legacy records remain isolated by their retained storage token', () => {
  assert.notEqual(
    projectionStorageName({}, { originalName: 'same.txt', storedFile: 'old-a_same.txt' }),
    projectionStorageName({}, { originalName: 'same.txt', storedFile: 'old-b_same.txt' })
  );
});
