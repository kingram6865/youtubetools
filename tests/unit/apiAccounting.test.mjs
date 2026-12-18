import test from 'node:test';
import assert from 'node:assert/strict';
import { createApiAccounting } from '../../utilities/apiAccounting.mjs';

const CHANNEL_A = 'UC_TEST_CHANNEL_A';
const CHANNEL_B = 'UC_TEST_CHANNEL_B';

const DAILY_QUOTA_ERROR = Object.freeze({
  category: 'DAILY_QUOTA_EXCEEDED',
  quotaMetric: 'youtube.googleapis.com/search_list',
  quotaLimit: 'defaultSearchListPerDayPerProject',
  quotaLimitValue: 100,
  retryable: false,
  scope: 'quota'
});

const SERVER_ERROR = Object.freeze({ category: 'SERVER_ERROR', httpStatus: 503, retryable: true, scope: 'request' });
const RESOURCE_ERROR = Object.freeze({ category: 'RESOURCE_NOT_FOUND', httpStatus: 404, retryable: false, scope: 'resource' });

function assertValues(actual, expected) {
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(actual[key], value, `Unexpected value for ${key}`);
  }
}

// 01 — Initialize empty accounting

test('initializes accounting with zero request counters', () => {
  const accounting = createApiAccounting();
  const summary = accounting.getSummary();
  assertValues(summary.totals, { requests: 0, attempts: 0, successes: 0, failures: 0, retries: 0, skipped: 0, pending: 0 });
});

// 02 — Register a logical request

test('registers a logical API request', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('channels.list');

  assert.ok(requestId);
  assertValues(accounting.getSummary().totals, { requests: 1, attempts: 0, pending: 1 });
});

// 03 — Generate unique request identifiers

test('generates unique identifiers for separate requests', () => {
  const accounting = createApiAccounting();
  const first = accounting.startRequest('channels.list');
  const second = accounting.startRequest('channels.list');

  assert.notEqual(first, second);
});

// 04 — Register an HTTP attempt

test('records the initial HTTP attempt without counting it as a retry', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('channels.list');

  accounting.recordAttempt(requestId);

  assertValues(accounting.getSummary().totals, { requests: 1, attempts: 1, retries: 0, pending: 1 });
});

// 05 — Successful completion

test('records successful request completion', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('channels.list');

  accounting.recordAttempt(requestId);
  accounting.completeRequest(requestId);

  assertValues(accounting.getSummary().totals, { requests: 1, attempts: 1, successes: 1, failures: 0, pending: 0 });
});

// 06 — Failed completion

test('records a terminal request failure', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('videos.list');

  accounting.recordAttempt(requestId);
  accounting.failRequest(requestId, RESOURCE_ERROR);

  assertValues(accounting.getSummary().totals, { requests: 1, attempts: 1, successes: 0, failures: 1, pending: 0 });
});

// 07 — Retry accounting

test('counts additional HTTP attempts as retries', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('videos.list');

  accounting.recordAttempt(requestId);
  accounting.recordAttempt(requestId);
  accounting.recordAttempt(requestId);
  accounting.completeRequest(requestId);

  assertValues(accounting.getSummary().totals, { requests: 1, attempts: 3, retries: 2, successes: 1, failures: 0, pending: 0 });
});

// 08 — Exhausted retries

test('records one logical failure after multiple HTTP attempts', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('videos.list');

  accounting.recordAttempt(requestId);
  accounting.recordAttempt(requestId);
  accounting.recordAttempt(requestId);
  accounting.failRequest(requestId, SERVER_ERROR);

  assertValues(accounting.getSummary().totals, { requests: 1, attempts: 3, retries: 2, successes: 0, failures: 1, pending: 0 });
});

// 09 — Skipped request

test('records a skipped request without consuming API quota', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('search.list');

  accounting.skipRequest(requestId);

  const summary = accounting.getSummary();

  assertValues(summary.totals, { requests: 1, attempts: 0, skipped: 1, failures: 0, pending: 0 });
  assert.equal(summary.quotas.search.estimatedConsumed, 0);
});

// 10 — Endpoint-specific accounting

test('maintains independent statistics for each API endpoint', () => {
  const accounting = createApiAccounting();
  const channels = accounting.startRequest('channels.list');
  const videos = accounting.startRequest('videos.list');

  accounting.recordAttempt(channels);
  accounting.completeRequest(channels);
  accounting.recordAttempt(videos);
  accounting.failRequest(videos, RESOURCE_ERROR);

  const summary = accounting.getSummary();

  assertValues(summary.endpoints['channels.list'], { requests: 1, attempts: 1, successes: 1, failures: 0 });
  assertValues(summary.endpoints['videos.list'], { requests: 1, attempts: 1, successes: 0, failures: 1 });
});

// 11 — Aggregate repeated endpoint requests

test('aggregates multiple requests against the same endpoint', () => {
  const accounting = createApiAccounting();

  for (let index = 0; index < 3; index++) {
    const requestId = accounting.startRequest('playlistItems.list');

    accounting.recordAttempt(requestId);
    accounting.completeRequest(requestId);
  }

  assertValues(accounting.getSummary().endpoints['playlistItems.list'], { requests: 3, attempts: 3, successes: 3, failures: 0 });
});

// 12 — Channel-specific accounting

test('maintains independent statistics for each channel', () => {
  const accounting = createApiAccounting();
  const first = accounting.startRequest('playlistItems.list', { channelId: CHANNEL_A });
  const second = accounting.startRequest('playlistItems.list', { channelId: CHANNEL_B });

  accounting.recordAttempt(first);
  accounting.completeRequest(first);
  accounting.recordAttempt(second);
  accounting.failRequest(second, RESOURCE_ERROR);

  const summary = accounting.getSummary();

  assertValues(summary.channels[CHANNEL_A], { requests: 1, attempts: 1, successes: 1, failures: 0 });
  assertValues(summary.channels[CHANNEL_B], { requests: 1, attempts: 1, successes: 0, failures: 1 });
});

// 13 — Aggregate channel requests across endpoints

test('aggregates channel statistics across different endpoints', () => {
  const accounting = createApiAccounting();
  const context = { channelId: CHANNEL_A };

  const first = accounting.startRequest('channels.list', context);
  const second = accounting.startRequest('playlistItems.list', context);

  accounting.recordAttempt(first);
  accounting.completeRequest(first);
  accounting.recordAttempt(second);
  accounting.completeRequest(second);

  assertValues(accounting.getSummary().channels[CHANNEL_A], { requests: 2, attempts: 2, successes: 2, failures: 0 });
});

// 14 — Requests without a channel

test('supports requests that are not associated with an individual channel', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('videos.list');

  accounting.recordAttempt(requestId);
  accounting.completeRequest(requestId);

  const summary = accounting.getSummary();

  assert.equal(summary.totals.successes, 1);
  assert.deepEqual(Object.keys(summary.channels), []);
});

// 15 — Batched channel requests

test('attributes a batched request to multiple channels without inflating global totals', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('channels.list', {
    channelIds: [CHANNEL_A, CHANNEL_B]
  });

  accounting.recordAttempt(requestId);
  accounting.completeRequest(requestId);

  const summary = accounting.getSummary();

  assert.equal(summary.totals.requests, 1);
  assert.equal(summary.totals.attempts, 1);
  assert.equal(summary.channels[CHANNEL_A].requests, 1);
  assert.equal(summary.channels[CHANNEL_B].requests, 1);
  assert.equal(summary.quotas.general.estimatedConsumed, 1);
});

// 16 — Deduplicate channel attribution

test('does not count duplicate channel identifiers within a batched request', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('channels.list', {
    channelId: CHANNEL_A, channelIds: [CHANNEL_A, CHANNEL_A, CHANNEL_B]
  });

  accounting.recordAttempt(requestId);
  accounting.completeRequest(requestId);

  const summary = accounting.getSummary();

  assert.equal(summary.channels[CHANNEL_A].requests, 1);
  assert.equal(summary.channels[CHANNEL_B].requests, 1);
  assert.equal(summary.totals.requests, 1);
});

// 17 — Search quota accounting

test('charges search requests against the dedicated search quota', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('search.list');

  accounting.recordAttempt(requestId);
  accounting.completeRequest(requestId);

  const summary = accounting.getSummary();

  assert.equal(summary.quotas.search.estimatedConsumed, 1);
  assert.equal(summary.quotas.general.estimatedConsumed, 0);
});

// 18 — General quota accounting

test('charges non-search endpoints against the general quota', () => {
  const accounting = createApiAccounting();
  const endpoints = ['channels.list', 'playlistItems.list', 'playlists.list', 'videos.list'];

  for (const endpoint of endpoints) {
    const requestId = accounting.startRequest(endpoint);

    accounting.recordAttempt(requestId);
    accounting.completeRequest(requestId);
  }

  const summary = accounting.getSummary();

  assert.equal(summary.quotas.general.estimatedConsumed, 4);
  assert.equal(summary.quotas.search.estimatedConsumed, 0);
});

// 19 — Retry quota accounting

test('includes retry attempts in estimated quota consumption', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('search.list');

  accounting.recordAttempt(requestId);
  accounting.recordAttempt(requestId);
  accounting.recordAttempt(requestId);
  accounting.completeRequest(requestId);

  assert.equal(accounting.getSummary().quotas.search.estimatedConsumed, 3);
});

// 20 — Failed attempt quota accounting

test('includes failed HTTP attempts in estimated quota consumption', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('videos.list');

  accounting.recordAttempt(requestId);
  accounting.failRequest(requestId, RESOURCE_ERROR);

  assert.equal(accounting.getSummary().quotas.general.estimatedConsumed, 1);
});

// 21 — Configurable endpoint quota costs

test('supports configurable endpoint quota costs', () => {
  const accounting = createApiAccounting({
    endpointCosts: { 'search.list': { bucket: 'search', cost: 2 } }
  });

  const requestId = accounting.startRequest('search.list');

  accounting.recordAttempt(requestId);
  accounting.completeRequest(requestId);

  assert.equal(accounting.getSummary().quotas.search.estimatedConsumed, 2);
});

// 22 — Initial quota availability

test('initializes quota buckets as available', () => {
  const accounting = createApiAccounting();

  assert.equal(accounting.isQuotaExhausted('search'), false);
  assert.equal(accounting.isQuotaExhausted('general'), false);
});

// 23 — Mark a quota exhausted

test('records quota exhaustion and associated Google metadata', () => {
  const accounting = createApiAccounting();

  accounting.markQuotaExhausted('search', DAILY_QUOTA_ERROR);

  assert.equal(accounting.isQuotaExhausted('search'), true);

  assertValues(accounting.getSummary().quotas.search, {
    exhausted: true,
    quotaMetric: 'youtube.googleapis.com/search_list',
    quotaLimit: 'defaultSearchListPerDayPerProject',
    quotaLimitValue: 100
  });
});

// 24 — Independent quota exhaustion

test('does not exhaust the general quota when the search quota is exhausted', () => {
  const accounting = createApiAccounting();

  accounting.markQuotaExhausted('search', DAILY_QUOTA_ERROR);

  assert.equal(accounting.isQuotaExhausted('search'), true);
  assert.equal(accounting.isQuotaExhausted('general'), false);
});

// 25 — Error category accounting

test('aggregates terminal failures by error category', () => {
  const accounting = createApiAccounting();
  const errors = [SERVER_ERROR, SERVER_ERROR, RESOURCE_ERROR];

  for (const error of errors) {
    const requestId = accounting.startRequest('videos.list');

    accounting.recordAttempt(requestId);
    accounting.failRequest(requestId, error);
  }

  assertValues(accounting.getSummary().errors, {
    SERVER_ERROR: 2, RESOURCE_NOT_FOUND: 1
  });
});

// 26 — Reject unknown request identifiers

test('rejects operations against unknown request identifiers', () => {
  const accounting = createApiAccounting();

  assert.throws(() => accounting.recordAttempt('unknown'), /unknown request/i);
  assert.throws(() => accounting.completeRequest('unknown'), /unknown request/i);
  assert.throws(() => accounting.failRequest('unknown', SERVER_ERROR), /unknown request/i);
  assert.throws(() => accounting.skipRequest('unknown'), /unknown request/i);
});

// 27 — Prevent duplicate completion

test('prevents duplicate completion and additional attempts after completion', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('videos.list');

  accounting.recordAttempt(requestId);
  accounting.completeRequest(requestId);

  assert.throws(() => accounting.completeRequest(requestId), /already finalized/i);
  assert.throws(() => accounting.failRequest(requestId, SERVER_ERROR), /already finalized/i);
  assert.throws(() => accounting.recordAttempt(requestId), /already finalized/i);
  assert.throws(() => accounting.skipRequest(requestId), /already finalized/i);

  assert.equal(accounting.getSummary().totals.successes, 1);
});

// 28 — Independent summary snapshots

test('returns independent accounting snapshots that cannot modify internal state', () => {
  const accounting = createApiAccounting();
  const requestId = accounting.startRequest('videos.list', { channelId: CHANNEL_A });

  accounting.recordAttempt(requestId);
  accounting.completeRequest(requestId);

  const first = accounting.getSummary();

  first.totals.requests = 999;
  first.endpoints['videos.list'].attempts = 999;
  first.channels[CHANNEL_A].successes = 999;
  first.quotas.general.estimatedConsumed = 999;

  const second = accounting.getSummary();

  assert.equal(second.totals.requests, 1);
  assert.equal(second.endpoints['videos.list'].attempts, 1);
  assert.equal(second.channels[CHANNEL_A].successes, 1);
  assert.equal(second.quotas.general.estimatedConsumed, 1);
});

// 29 — Independent execution accounting

test('isolates accounting state between separate executions', () => {
  const first = createApiAccounting();
  const second = createApiAccounting();

  const requestId = first.startRequest('search.list');

  first.recordAttempt(requestId);
  first.completeRequest(requestId);
  first.markQuotaExhausted('search', DAILY_QUOTA_ERROR);

  assert.equal(first.getSummary().totals.requests, 1);
  assert.equal(second.getSummary().totals.requests, 0);
  assert.equal(second.isQuotaExhausted('search'), false);
});

// 30 — Execution duration

test('reports execution start time and elapsed duration', () => {
  let now = 1797494400000;

  const accounting = createApiAccounting({ clock: () => now });

  now += 2500;

  const summary = accounting.getSummary();

  assert.equal(summary.startedAt, '2026-12-17T08:00:00.000Z');
  assert.equal(summary.durationMs, 2500);
});


// 31 — Identify the Pacific Time quota window

test('identifies the current Pacific Time quota window', () => {
  const now = Date.parse('2026-12-18T07:59:59Z');
  const accounting = createApiAccounting({ clock: () => now });
  const summary = accounting.getSummary();

  assert.equal(summary.quotaTimeZone, 'America/Los_Angeles');
  assert.equal(summary.quotaDate, '2026-12-17');
});

// 32 — Associate quota exhaustion with a daily window

test('records the quota date when exhaustion occurs', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('search', DAILY_QUOTA_ERROR);

  assertValues(accounting.getSummary().quotas.search, {
    exhausted: true,
    exhaustedOn: '2026-12-18',
    exhaustionCount: 1,
    resetCount: 0
  });
});

// 33 — Preserve exhaustion before midnight

test('maintains quota exhaustion until Pacific midnight', () => {
  let now = Date.parse('2026-12-18T12:00:00Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('general', DAILY_QUOTA_ERROR);

  now = Date.parse('2026-12-19T07:59:59Z');

  assert.equal(accounting.isQuotaExhausted('general'), true);
});

// 34 — Winter quota reset

test('releases quota exhaustion at Pacific midnight during standard time', () => {
  let now = Date.parse('2026-12-19T07:59:59Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('general', DAILY_QUOTA_ERROR);

  now = Date.parse('2026-12-19T08:00:00Z');

  assert.equal(accounting.isQuotaExhausted('general'), false);
  assert.equal(accounting.getSummary().quotas.general.resetCount, 1);
});

// 35 — Summer quota reset

test('releases quota exhaustion at Pacific midnight during daylight saving time', () => {
  let now = Date.parse('2026-07-18T06:59:59Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('search', DAILY_QUOTA_ERROR);

  now = Date.parse('2026-07-18T07:00:00Z');

  assert.equal(accounting.isQuotaExhausted('search'), false);
});

// 36 — Spring daylight saving transition

test('handles the 23-hour quota window during the spring daylight saving transition', () => {
  let now = Date.parse('2026-03-08T08:00:00Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('general', DAILY_QUOTA_ERROR);

  now = Date.parse('2026-03-09T06:59:59Z');

  assert.equal(accounting.isQuotaExhausted('general'), true);

  now = Date.parse('2026-03-09T07:00:00Z');

  assert.equal(accounting.isQuotaExhausted('general'), false);
});

// 37 — Autumn daylight saving transition

test('handles the 25-hour quota window during the autumn daylight saving transition', () => {
  let now = Date.parse('2026-11-01T07:00:00Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('general', DAILY_QUOTA_ERROR);

  now = Date.parse('2026-11-02T07:59:59Z');

  assert.equal(accounting.isQuotaExhausted('general'), true);

  now = Date.parse('2026-11-02T08:00:00Z');

  assert.equal(accounting.isQuotaExhausted('general'), false);
});

// 38 — Preserve execution statistics

test('preserves execution statistics after a daily quota reset', () => {
  let now = Date.parse('2026-12-19T07:59:59Z');
  const accounting = createApiAccounting({ clock: () => now });

  const requestId = accounting.startRequest('channels.list', { channelId: CHANNEL_A });

  accounting.recordAttempt(requestId);
  accounting.completeRequest(requestId);
  accounting.markQuotaExhausted('general', DAILY_QUOTA_ERROR);

  const before = accounting.getSummary();

  now = Date.parse('2026-12-19T08:00:00Z');

  const after = accounting.getSummary();

  assert.deepEqual(after.totals, before.totals);
  assert.deepEqual(after.endpoints, before.endpoints);
  assert.deepEqual(after.channels, before.channels);
  assert.deepEqual(after.errors, before.errors);
  assert.equal(after.startedAt, before.startedAt);
  assert.equal(after.quotas.general.estimatedConsumed, before.quotas.general.estimatedConsumed);
  assert.equal(after.quotas.general.exhausted, false);
});

// 39 — Prevent repeated reset counting

test('counts a quota recovery only once', () => {
  let now = Date.parse('2026-12-19T07:59:59Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('general', DAILY_QUOTA_ERROR);

  now = Date.parse('2026-12-19T08:00:00Z');

  accounting.isQuotaExhausted('general');
  accounting.isQuotaExhausted('general');
  accounting.getSummary();
  accounting.getSummary();

  assert.equal(accounting.getSummary().quotas.general.resetCount, 1);
});

// 40 — Prevent repeated exhaustion counting

test('counts repeated exhaustion reports within the same window only once', () => {
  const now = Date.parse('2026-12-18T12:00:00Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('search', DAILY_QUOTA_ERROR);
  accounting.markQuotaExhausted('search', DAILY_QUOTA_ERROR);
  accounting.markQuotaExhausted('search', DAILY_QUOTA_ERROR);

  assert.equal(accounting.getSummary().quotas.search.exhaustionCount, 1);
});

// 41 — Exhaustion in consecutive daily windows

test('supports repeated quota exhaustion and recovery across daily windows', () => {
  let now = Date.parse('2026-12-19T07:59:59Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('general', DAILY_QUOTA_ERROR);

  now = Date.parse('2026-12-19T08:00:00Z');

  assert.equal(accounting.isQuotaExhausted('general'), false);

  accounting.markQuotaExhausted('general', DAILY_QUOTA_ERROR);

  assert.equal(accounting.isQuotaExhausted('general'), true);

  now = Date.parse('2026-12-20T08:00:00Z');

  assert.equal(accounting.isQuotaExhausted('general'), false);

  assertValues(accounting.getSummary().quotas.general, {
    exhaustionCount: 2,
    resetCount: 2,
    exhaustedOn: null
  });
});

// 42 — Independent quota bucket recovery

test('recovers exhausted quota buckets independently', () => {
  let now = Date.parse('2026-12-19T07:59:59Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('search', DAILY_QUOTA_ERROR);

  now = Date.parse('2026-12-19T08:00:00Z');

  accounting.markQuotaExhausted('general', DAILY_QUOTA_ERROR);

  assert.equal(accounting.isQuotaExhausted('search'), false);
  assert.equal(accounting.isQuotaExhausted('general'), true);
  assert.equal(accounting.getSummary().quotas.search.resetCount, 1);
  assert.equal(accounting.getSummary().quotas.general.resetCount, 0);
});

// 43 — Recovery after multiple days

test('recovers an exhausted quota after multiple daily windows have elapsed', () => {
  let now = Date.parse('2026-12-18T12:00:00Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('general', DAILY_QUOTA_ERROR);

  now = Date.parse('2026-12-23T12:00:00Z');

  assert.equal(accounting.isQuotaExhausted('general'), false);
  assert.equal(accounting.getSummary().quotas.general.resetCount, 1);
});

// 44 — Protect against backward clock changes

test('does not release quota exhaustion when the clock moves backward', () => {
  let now = Date.parse('2026-12-18T12:00:00Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('general', DAILY_QUOTA_ERROR);

  now = Date.parse('2026-12-17T12:00:00Z');

  assert.equal(accounting.isQuotaExhausted('general'), true);
  assert.equal(accounting.getSummary().quotas.general.resetCount, 0);
});

// 45 — Preserve Google quota diagnostics

test('preserves Google quota error metadata after quota recovery', () => {
  let now = Date.parse('2026-12-19T07:59:59Z');
  const accounting = createApiAccounting({ clock: () => now });

  accounting.markQuotaExhausted('search', DAILY_QUOTA_ERROR);

  now = Date.parse('2026-12-19T08:00:00Z');

  assertValues(accounting.getSummary().quotas.search, {
    exhausted: false,
    exhaustedOn: null,
    quotaMetric: DAILY_QUOTA_ERROR.quotaMetric,
    quotaLimit: DAILY_QUOTA_ERROR.quotaLimit,
    quotaLimitValue: DAILY_QUOTA_ERROR.quotaLimitValue,
    exhaustionCount: 1,
    resetCount: 1
  });
});
