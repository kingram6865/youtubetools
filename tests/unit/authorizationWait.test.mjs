import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuthorizationWait, isIpRestriction } from '../../services/authorizationWait.mjs';

const CHANNEL_ID = 'UC_TEST_CHANNEL';
const OLD_IP = '203.0.113.10';
const NEW_IP = '203.0.113.25';

const SUCCESS = Object.freeze({ success: true, skipped: false, data: { items: [] }, error: null });

function failure(category, overrides = {}) {
  return {
    success: false,
    skipped: false,
    data: null,
    error: {
      category,
      apiKeyEnv: 'API_KEY2',
      httpStatus: 403,
      googleReason: 'ACCESS_DENIED',
      ...overrides
    }
  };
}

const RESTRICTED = failure('IP_RESTRICTION');
const SUSPECTED = failure('SUSPECTED_IP_RESTRICTION');

function setup({
  requests = [SUCCESS],
  checks = [SUCCESS],
  intervalSeconds = 300,
  notificationFailures = 0
} = {}) {
  const calls = {
    requests: [],
    checks: [],
    sleeps: [],
    observations: [],
    results: [],
    contexts: [],
    notifications: [],
    warnings: [],
    information: []
  };

  const requestQueue = [...requests];
  const checkQueue = [...checks];

  const state = {
    hostname: 'apollo',
    currentIp: NEW_IP,
    previousIp: OLD_IP,
    lastSuccessfulIp: OLD_IP
  };

  const youtube = {
    async request(endpoint, params, context) {
      calls.requests.push({ endpoint, params, context });

      if (!requestQueue.length) throw new Error('Unexpected API request');

      return requestQueue.shift();
    },

    async checkAuthorization(channelId) {
      calls.checks.push(channelId);

      if (!checkQueue.length) throw new Error('Unexpected authorization check');

      return checkQueue.shift();
    },

    setIpContext(context) {
      calls.contexts.push(context);
    }
  };

  const ipMonitor = {
    getState() {
      return { ...state };
    },

    getIpContext() {
      return {
        currentIp: state.currentIp,
        previousIp: state.previousIp,
        lastSuccessfulIp: state.lastSuccessfulIp
      };
    },

    async observe() {
      calls.observations.push(state.currentIp);

      return { ...state };
    },

    async recordApiResult(result, options = {}) {
      calls.results.push({ result, options });

      return { ...state };
    }
  };

  const notifications = {
    async sendMail(subject, message) {
      calls.notifications.push({ subject, message });

      if (notificationFailures > 0) {
        notificationFailures--;

        throw new Error('Mail unavailable');
      }

      return { success: true };
    }
  };

  const logger = {
    warn: message => calls.warnings.push(message),
    info: message => calls.information.push(message)
  };

  const service = createAuthorizationWait({
    youtube,
    ipMonitor,
    notifications,
    intervalSeconds,
    sleepFunction: async duration => calls.sleeps.push(duration),
    logger
  });

  return { service, calls, state };
}

async function request(service) {
  return service.request('channels.list', { part: 'snippet', id: CHANNEL_ID }, { channelId: CHANNEL_ID });
}

test('recognizes explicit IP restrictions', () => {
  assert.equal(isIpRestriction(RESTRICTED.error), true);
});

test('recognizes suspected IP restrictions', () => {
  assert.equal(isIpRestriction(SUSPECTED.error), true);
});

test('does not treat unrelated API errors as IP restrictions', () => {
  assert.equal(isIpRestriction(failure('DAILY_QUOTA_EXCEEDED').error), false);
  assert.equal(isIpRestriction(failure('INVALID_API_KEY').error), false);
  assert.equal(isIpRestriction(failure('RESOURCE_NOT_FOUND').error), false);
  assert.equal(isIpRestriction(null), false);
});

test('returns successful API requests without waiting', async () => {
  const { service, calls } = setup();

  const result = await request(service);

  assert.equal(result.success, true);
  assert.equal(calls.sleeps.length, 0);
  assert.equal(calls.checks.length, 0);
  assert.equal(calls.notifications.length, 0);
});

test('returns unrelated API failures without waiting', async () => {
  const error = failure('RESOURCE_NOT_FOUND');
  const { service, calls } = setup({ requests: [error] });

  const result = await request(service);

  assert.equal(result.error.category, 'RESOURCE_NOT_FOUND');
  assert.equal(calls.sleeps.length, 0);
  assert.equal(calls.checks.length, 0);
});

test('waits after an explicit IP restriction', async () => {
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS] });

  const result = await request(service);

  assert.equal(result.success, true);
  assert.deepEqual(calls.sleeps, [300000]);
  assert.deepEqual(calls.checks, [CHANNEL_ID]);
});

test('waits after a suspected IP restriction', async () => {
  const { service, calls } = setup({ requests: [SUSPECTED, SUCCESS] });

  const result = await request(service);

  assert.equal(result.success, true);
  assert.equal(calls.checks.length, 1);
});

test('uses the configured authorization check interval', async () => {
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS], intervalSeconds: 600 });

  await request(service);

  assert.deepEqual(calls.sleeps, [600000]);
});

test('continues waiting beyond the ordinary API retry limit', async () => {
  const checks = [...Array(20).fill(RESTRICTED), SUCCESS];
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS], checks });

  const result = await request(service);

  assert.equal(result.success, true);
  assert.equal(calls.checks.length, 21);
  assert.equal(calls.sleeps.length, 21);
});

test('does not execute normal API requests while authorization is unavailable', async () => {
  const checks = [RESTRICTED, RESTRICTED, RESTRICTED, SUCCESS];
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS], checks });

  await request(service);

  assert.equal(calls.requests.length, 2);
  assert.equal(calls.checks.length, 4);
});

test('resumes the original request with its original parameters', async () => {
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS] });

  const params = { part: 'snippet,contentDetails', pageToken: 'NEXT_PAGE', maxResults: 50 };
  const context = { channelId: CHANNEL_ID, playlistId: 'UU_TEST_PLAYLIST' };

  await service.request('playlistItems.list', params, context);

  assert.deepEqual(calls.requests[0], calls.requests[1]);
  assert.deepEqual(calls.requests[1], { endpoint: 'playlistItems.list', params, context });
});

test('identifies the rejected API key environment variable in notifications', async () => {
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS] });

  await request(service);

  assert.match(calls.notifications[0].subject, /API_KEY2/);
  assert.match(calls.notifications[0].message, /API key environment variable: API_KEY2/);
});

test('reports the current and previous IP addresses in authorization notifications', async () => {
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS] });

  await request(service);

  assert.ok(calls.notifications[0].message.includes(`Current IP: ${NEW_IP}`));
  assert.ok(calls.notifications[0].message.includes(`Previous IP: ${OLD_IP}`));
});

test('notifies the owner that the updater will wait indefinitely', async () => {
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS] });

  await request(service);

  assert.match(calls.notifications[0].message, /wait indefinitely/i);
});

test('sends one initial notification during repeated authorization failures', async () => {
  const checks = [RESTRICTED, RESTRICTED, RESTRICTED, SUCCESS];
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS], checks });

  await request(service);

  const notices = calls.notifications.filter(item => /authorization required/.test(item.subject));

  assert.equal(notices.length, 1);
});

test('sends a recovery notification after authorization is restored', async () => {
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS] });

  await request(service);

  assert.equal(calls.notifications.length, 2);
  assert.match(calls.notifications[1].subject, /authorization restored/);
  assert.match(calls.notifications[1].message, /API_KEY2/);
});

test('retries an unsuccessful authorization notification', async () => {
  const checks = [RESTRICTED, SUCCESS];
  const { service, calls } = setup({
    requests: [RESTRICTED, SUCCESS],
    checks,
    notificationFailures: 1
  });

  const result = await request(service);

  assert.equal(result.success, true);
  assert.equal(calls.notifications.length, 3);
  assert.match(calls.warnings.join('\n'), /Notification failed/);
});

test('refreshes public IP observations before each authorization check', async () => {
  const checks = [RESTRICTED, RESTRICTED, SUCCESS];
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS], checks });

  await request(service);

  assert.equal(calls.observations.length, 3);
});

test('records successful API authorization recovery', async () => {
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS] });

  await request(service);

  assert.equal(calls.results[0].result.success, true);
  assert.equal(calls.results[0].options.notify, false);
});

test('updates the last successful IP context after authorization recovery', async () => {
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS] });

  await request(service);

  assert.equal(calls.contexts.at(-1).lastSuccessfulIp, NEW_IP);
});

test('terminates authorization waiting after an invalid API key response', async () => {
  const invalid = failure('INVALID_API_KEY');
  const { service, calls } = setup({ requests: [RESTRICTED], checks: [invalid] });

  const result = await request(service);

  assert.equal(result.error.category, 'INVALID_API_KEY');
  assert.equal(calls.checks.length, 1);
  assert.equal(calls.requests.length, 1);
});

test('terminates authorization waiting after an authentication failure', async () => {
  const invalid = failure('AUTHENTICATION_FAILED');
  const { service, calls } = setup({ requests: [RESTRICTED], checks: [invalid] });

  const result = await request(service);

  assert.equal(result.error.category, 'AUTHENTICATION_FAILED');
  assert.equal(calls.checks.length, 1);
});

test('terminates authorization waiting after a canceled request', async () => {
  const canceled = failure('REQUEST_CANCELED');
  const { service, calls } = setup({ requests: [RESTRICTED], checks: [canceled] });

  const result = await request(service);

  assert.equal(result.error.category, 'REQUEST_CANCELED');
  assert.equal(calls.checks.length, 1);
});

test('continues waiting after a temporary network failure', async () => {
  const checks = [failure('NETWORK_ERROR'), SUCCESS];
  const { service, calls } = setup({ requests: [RESTRICTED, SUCCESS], checks });

  const result = await request(service);

  assert.equal(result.success, true);
  assert.equal(calls.checks.length, 2);
});

test('rejects an invalid authorization check interval', () => {
  assert.throws(() => setup({ intervalSeconds: 0 }), /invalid authorization check interval/i);
  assert.throws(() => setup({ intervalSeconds: -1 }), /invalid authorization check interval/i);
  assert.throws(() => setup({ intervalSeconds: 1.5 }), /invalid authorization check interval/i);
});
