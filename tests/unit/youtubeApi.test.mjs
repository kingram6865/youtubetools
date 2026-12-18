
import test from 'node:test';
import assert from 'node:assert/strict';
import { createYouTubeApi } from '../../services/youtubeApi.mjs';

const API_KEY = 'TEST_API_KEY_SECRET';
const CHANNEL_A = 'UC_TEST_CHANNEL_A';
const CHANNEL_B = 'UC_TEST_CHANNEL_B';

const RESPONSE_DATA = {
  items: [{ id: CHANNEL_A }],
  pageInfo: { totalResults: 1, resultsPerPage: 1 }
};

function createHttpError(status, reason = null, metadata = {}, message = 'API request failed') {
  return {
    message,
    response: {
      status,
      data: {
        error: {
          code: status,
          message,
          details: reason ? [{
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason,
            domain: 'googleapis.com',
            metadata
          }] : []
        }
      }
    }
  };
}

function createDailyQuotaError(bucket = 'search') {
  return createHttpError(429, 'RATE_LIMIT_EXCEEDED', {
    quota_metric: bucket === 'search'
      ? 'youtube.googleapis.com/search_list'
      : 'youtube.googleapis.com/default',
    quota_limit: bucket === 'search'
      ? 'defaultSearchListPerDayPerProject'
      : 'defaultPerDayPerProject',
    quota_limit_value: bucket === 'search' ? '100' : '10000',
    quota_unit: '1/d/{project}'
  });
}

function createMockClient(outcomes = []) {
  const calls = [];
  let index = 0;

  const client = {
    async get(url, config) {
      calls.push({ url, config });

      const outcome = outcomes[index++];

      if (outcome?.error) throw outcome.error;

      return { status: 200, data: outcome?.data ?? RESPONSE_DATA };
    }
  };

  return { client, calls };
}

function setup(outcomes = [], options = {}) {
  const { client, calls } = createMockClient(outcomes);
  const delays = [];

  const youtube = createYouTubeApi({
    apiKey: API_KEY,
    client,
    sleep: async delay => { delays.push(delay); },
    ...options
  });

  return { youtube, calls, delays };
}

// 01 — Require an API key

test('rejects missing API credentials', () => {
  assert.throws(() => createYouTubeApi({ apiKey: '' }), /API key/i);
  assert.throws(() => createYouTubeApi({ apiKey: null }), /API key/i);
});

// 02 — Successful API request

test('returns successful YouTube response data', async () => {
  const { youtube } = setup();
  const result = await youtube.request('channels.list', { part: 'snippet', id: CHANNEL_A });

  assert.equal(result.success, true);
  assert.equal(result.skipped, false);
  assert.equal(result.error, null);
  assert.deepEqual(result.data, RESPONSE_DATA);
});

// 03 — Correct endpoint construction

test('constructs the correct YouTube API endpoint', async () => {
  const { youtube, calls } = setup();

  await youtube.request('playlistItems.list', { part: 'snippet', playlistId: 'UU_TEST' });

  assert.equal(calls[0].url, 'https://www.googleapis.com/youtube/v3/playlistItems');
});

// 04 — API key authentication

test('supplies the configured API key through Axios parameters', async () => {
  const { youtube, calls } = setup();

  await youtube.request('channels.list', { part: 'snippet', id: CHANNEL_A });

  assert.equal(calls[0].config.params.key, API_KEY);
  assert.equal(calls[0].url.includes(API_KEY), false);
});

// 05 — Preserve API parameters

test('preserves request parameters without modifying the caller object', async () => {
  const { youtube, calls } = setup();
  const params = { part: 'snippet,contentDetails', id: CHANNEL_A, maxResults: 50 };

  await youtube.request('channels.list', params);

  assert.deepEqual(calls[0].config.params, { ...params, key: API_KEY });
  assert.equal(Object.hasOwn(params, 'key'), false);
});

// 06 — Prevent API key override

test('does not allow request parameters to override the configured API key', async () => {
  const { youtube, calls } = setup();

  await youtube.request('channels.list', { key: 'UNAUTHORIZED_KEY' });

  assert.equal(calls[0].config.params.key, API_KEY);
});

// 07 — Pagination

test('preserves pagination tokens', async () => {
  const { youtube, calls } = setup();

  await youtube.request('playlistItems.list', { playlistId: 'UU_TEST', pageToken: 'NEXT_PAGE' });

  assert.equal(calls[0].config.params.pageToken, 'NEXT_PAGE');
});

// 08 — Default timeout

test('applies the default HTTP timeout', async () => {
  const { youtube, calls } = setup();

  await youtube.request('videos.list');

  assert.equal(calls[0].config.timeout, 30000);
});

// 09 — Configurable timeout

test('supports a configurable HTTP timeout', async () => {
  const { youtube, calls } = setup([], { timeout: 5000 });

  await youtube.request('videos.list');

  assert.equal(calls[0].config.timeout, 5000);
});

// 10 — Unsupported endpoint

test('rejects unsupported endpoints without making HTTP requests', async () => {
  const { youtube, calls } = setup();

  await assert.rejects(() => youtube.request('unsupported.list'), /unsupported endpoint/i);
  assert.equal(calls.length, 0);
});

// 11 — Successful request accounting

test('records successful requests in the accounting summary', async () => {
  const { youtube } = setup();

  await youtube.request('channels.list');

  const { totals, quotas } = youtube.getSummary();

  assert.equal(totals.requests, 1);
  assert.equal(totals.attempts, 1);
  assert.equal(totals.successes, 1);
  assert.equal(totals.pending, 0);
  assert.equal(quotas.general.estimatedConsumed, 1);
});

// 12 — Retry a server error

test('retries a temporary server error and returns the successful response', async () => {
  const { youtube, calls, delays } = setup([
    { error: createHttpError(503) },
    { data: RESPONSE_DATA }
  ]);

  const result = await youtube.request('videos.list');

  assert.equal(result.success, true);
  assert.equal(calls.length, 2);
  assert.equal(delays.length, 1);
  assert.equal(youtube.getSummary().totals.retries, 1);
});

// 13 — Exponential backoff

test('applies exponential retry delays', async () => {
  const { youtube, delays } = setup([
    { error: createHttpError(503) },
    { error: createHttpError(502) },
    { data: RESPONSE_DATA }
  ], { retryDelay: 1000 });

  await youtube.request('videos.list');

  assert.deepEqual(delays, [1000, 2000]);
});

// 14 — Default retry limit

test('stops retrying after three total HTTP attempts', async () => {
  const error = createHttpError(503);
  const { youtube, calls } = setup([{ error }, { error }, { error }, { error }]);

  const result = await youtube.request('videos.list');
  const { totals } = youtube.getSummary();

  assert.equal(result.success, false);
  assert.equal(result.error.category, 'SERVER_ERROR');
  assert.equal(calls.length, 3);
  assert.equal(totals.retries, 2);
  assert.equal(totals.failures, 1);
  assert.equal(totals.pending, 0);
});

// 15 — Configurable retry limit

test('supports disabling retries through the maximum attempt configuration', async () => {
  const { youtube, calls } = setup([{ error: createHttpError(503) }], { maxAttempts: 1 });

  const result = await youtube.request('videos.list');

  assert.equal(result.success, false);
  assert.equal(calls.length, 1);
});

// 16 — Retry network failures

test('retries a temporary network failure', async () => {
  const { youtube, calls } = setup([
    { error: { code: 'ECONNRESET', message: 'Connection reset' } },
    { data: RESPONSE_DATA }
  ]);

  const result = await youtube.request('videos.list');

  assert.equal(result.success, true);
  assert.equal(calls.length, 2);
});

// 17 — Retry temporary rate limits

test('retries a temporary API rate limit', async () => {
  const error = createHttpError(429, 'RATE_LIMIT_EXCEEDED', {
    quota_limit: 'RequestsPerMinutePerProject',
    quota_unit: '1/min/{project}'
  });

  const { youtube, calls } = setup([{ error }, { data: RESPONSE_DATA }]);

  const result = await youtube.request('videos.list');

  assert.equal(result.success, true);
  assert.equal(calls.length, 2);
});

// 18 — Non-retryable resource error

test('does not retry a missing resource', async () => {
  const { youtube, calls } = setup([{ error: createHttpError(404) }]);

  const result = await youtube.request('videos.list');

  assert.equal(result.success, false);
  assert.equal(result.error.category, 'RESOURCE_NOT_FOUND');
  assert.equal(calls.length, 1);
});

// 19 — Continue after a resource failure

test('allows unrelated requests after a resource-specific failure', async () => {
  const { youtube, calls } = setup([{ error: createHttpError(404) }, { data: RESPONSE_DATA }]);

  const first = await youtube.request('videos.list');
  const second = await youtube.request('channels.list');

  assert.equal(first.success, false);
  assert.equal(second.success, true);
  assert.equal(calls.length, 2);
  assert.equal(youtube.getGlobalFailure(), null);
});

// 20 — Daily search quota exhaustion

test('does not retry an exhausted daily search quota', async () => {
  const { youtube, calls } = setup([{ error: createDailyQuotaError() }]);

  const result = await youtube.request('search.list');

  assert.equal(result.error.category, 'DAILY_QUOTA_EXCEEDED');
  assert.equal(calls.length, 1);
  assert.equal(youtube.getSummary().quotas.search.exhausted, true);
});

// 21 — Block exhausted search quota

test('skips subsequent requests against an exhausted search quota', async () => {
  const { youtube, calls } = setup([{ error: createDailyQuotaError() }]);

  await youtube.request('search.list');

  const result = await youtube.request('search.list');

  assert.equal(result.success, false);
  assert.equal(result.skipped, true);
  assert.equal(result.error.category, 'DAILY_QUOTA_EXCEEDED');
  assert.equal(calls.length, 1);
  assert.equal(youtube.getSummary().totals.skipped, 1);
});

// 22 — Independent quota enforcement

test('continues general API requests after search quota exhaustion', async () => {
  const { youtube, calls } = setup([
    { error: createDailyQuotaError() },
    { data: RESPONSE_DATA }
  ]);

  await youtube.request('search.list');

  const result = await youtube.request('channels.list');

  assert.equal(result.success, true);
  assert.equal(calls.length, 2);
  assert.equal(youtube.getSummary().quotas.general.exhausted, false);
});

// 23 — General quota exhaustion

test('blocks other general endpoints after general quota exhaustion', async () => {
  const { youtube, calls } = setup([
    { error: createDailyQuotaError('general') },
    { data: RESPONSE_DATA }
  ]);

  await youtube.request('videos.list');

  const blocked = await youtube.request('channels.list');
  const search = await youtube.request('search.list');

  assert.equal(blocked.skipped, true);
  assert.equal(search.success, true);
  assert.equal(calls.length, 2);
});

// 24 — Invalid API key

test('blocks subsequent API requests after an invalid API key error', async () => {
  const { youtube, calls } = setup([{ error: createHttpError(400, 'API_KEY_INVALID') }]);

  await youtube.request('channels.list');

  const result = await youtube.request('videos.list');

  assert.equal(result.skipped, true);
  assert.equal(result.error.category, 'INVALID_API_KEY');
  assert.equal(calls.length, 1);
});

// 25 — Explicit IP restriction

test('blocks subsequent requests after an explicit IP restriction', async () => {
  const error = createHttpError(403, 'API_KEY_IP_ADDRESS_BLOCKED');
  const { youtube, calls } = setup([{ error }]);

  await youtube.request('channels.list');

  const result = await youtube.request('playlistItems.list');

  assert.equal(result.skipped, true);
  assert.equal(result.error.category, 'IP_RESTRICTION');
  assert.equal(calls.length, 1);
});

// 26 — Suspected IP restriction

test('passes public IP context to the error classifier', async () => {
  const { youtube } = setup([{ error: createHttpError(403, 'ACCESS_DENIED') }]);

  youtube.setIpContext({
    currentIp: '203.0.113.25',
    previousIp: '203.0.113.10',
    lastSuccessfulIp: '203.0.113.10'
  });

  const result = await youtube.request('channels.list');

  assert.equal(result.error.category, 'SUSPECTED_IP_RESTRICTION');
  assert.equal(result.error.currentIp, '203.0.113.25');
  assert.equal(result.error.ipChanged, true);
});

// 27 — Credential protection

test('does not expose credentials or raw Axios objects in failed responses', async () => {
  const error = createHttpError(403, 'ACCESS_DENIED', {}, `Rejected key ${API_KEY}`);

  error.config = { params: { key: API_KEY } };
  error.request = { secret: API_KEY };

  const { youtube } = setup([{ error }]);

  const result = await youtube.request('channels.list');

  assert.equal(JSON.stringify(result).includes(API_KEY), false);
  assert.equal(Object.hasOwn(result.error, 'config'), false);
  assert.equal(Object.hasOwn(result.error, 'request'), false);
});

// 28 — Batched channel accounting

test('attributes batched requests to all participating channels', async () => {
  const { youtube } = setup();
  const channelIds = [CHANNEL_A, CHANNEL_B];

  await youtube.request('channels.list', { id: channelIds.join(',') }, { channelIds });

  const summary = youtube.getSummary();

  assert.equal(summary.totals.attempts, 1);
  assert.equal(summary.channels[CHANNEL_A].attempts, 1);
  assert.equal(summary.channels[CHANNEL_B].attempts, 1);
});

// 29 — Request cancellation

test('does not retry an intentionally canceled request', async () => {
  const error = { code: 'ERR_CANCELED', message: 'Request canceled' };
  const { youtube, calls } = setup([{ error }]);

  const result = await youtube.request('videos.list');

  assert.equal(result.error.category, 'REQUEST_CANCELED');
  assert.equal(calls.length, 1);
  assert.equal(youtube.getGlobalFailure(), null);
});

// 30 — Independent global failure snapshots

test('does not expose mutable internal global failure state', async () => {
  const { youtube } = setup([{ error: createHttpError(400, 'API_KEY_INVALID') }]);

  await youtube.request('channels.list');

  const failure = youtube.getGlobalFailure();

  failure.category = 'MODIFIED';

  assert.equal(youtube.getGlobalFailure().category, 'INVALID_API_KEY');
});
