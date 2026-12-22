import assert from 'node:assert/strict';
import test from 'node:test';

import { VIPS } from '../src/config/vips.js';
import {
  _statsCheckCompletedToday,
  _statsRetryDeferred
} from '../src/scheduler/musicWrapMonitor.js';

function useVips(t, vips) {
  const original = [...VIPS];
  t.after(() => VIPS.splice(0, VIPS.length, ...original));
  VIPS.splice(0, VIPS.length, ...vips);
}

test('MusicWrap defers stale-stat retries only until the persisted deadline', () => {
  const now = Date.parse('2026-09-02T10:00:00.000Z');
  assert.equal(
    _statsRetryDeferred({ nextRetryAt: '2026-09-02T11:00:00.000Z' }, now),
    true
  );
  assert.equal(
    _statsRetryDeferred({ nextRetryAt: '2026-09-02T09:00:00.000Z' }, now),
    false
  );
  assert.equal(_statsRetryDeferred({ nextRetryAt: 'not-a-date' }, now), false);
});

test('MusicWrap only treats a same-day stats check as complete after all sends', t => {
  const vips = [{ wa: 'music-wrap-test-1@c.us' }, { wa: 'music-wrap-test-2@c.us' }];
  useVips(t, vips);
  const today = '2026-09-02';
  const statsTimestamp = '2026-09-02T08:00:00.000Z';
  const sentToday = Object.fromEntries(vips.map(vip => [vip.wa, today]));

  assert.equal(
    _statsCheckCompletedToday({ lastCheckDate: today, lastStatsTimestamp: statsTimestamp, lastSentDate: sentToday }, today, statsTimestamp),
    true
  );
  const incomplete = { ...sentToday };
  delete incomplete[vips[0].wa];
  assert.equal(
    _statsCheckCompletedToday({ lastCheckDate: today, lastStatsTimestamp: statsTimestamp, lastSentDate: incomplete }, today, statsTimestamp),
    false
  );
});

test('MusicWrap with no VIPs still requires the current day and stats timestamp', t => {
  useVips(t, []);
  const today = '2026-09-02';
  const statsTimestamp = '2026-09-02T08:00:00.000Z';
  const state = { lastCheckDate: today, lastStatsTimestamp: statsTimestamp, lastSentDate: {} };

  assert.equal(_statsCheckCompletedToday(state, today, statsTimestamp), true);
  assert.equal(_statsCheckCompletedToday(state, '2026-09-03', statsTimestamp), false);
  assert.equal(_statsCheckCompletedToday(state, today, '2026-09-02T09:00:00.000Z'), false);
  assert.equal(_statsCheckCompletedToday(null, today, statsTimestamp), false);
});
