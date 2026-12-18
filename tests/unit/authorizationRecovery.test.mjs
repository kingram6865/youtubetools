import test from 'node:test';
import assert from 'node:assert/strict';
import { createYouTubeApi } from '../../services/youtubeApi.mjs';
import { createAuthorizationWait } from '../../services/authorizationWait.mjs';
import { createApiAccounting } from '../../utilities/apiAccounting.mjs';

const CHANNEL = 'UC_TEST';
const KEY = 'TEST_SECRET';
function error(status, reason, metadata = {}) {
  return { response: { status, data: { error: { code: status, message: reason,
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, metadata }] } } } };
}
const blocked = error(403, 'API_KEY_IP_ADDRESS_BLOCKED');
const quota = error(429, 'RATE_LIMIT_EXCEEDED', {
  quota_metric: 'youtube.googleapis.com/default', quota_limit: 'defaultPerDayPerProject',
  quota_unit: '1/d/{project}'
});
function setup(outcomes, { change = false, persisted = null, quotaReset = false } = {}) {
  let now = Date.parse('2026-12-19T07:45:00Z');
  const calls = [], mail = [], sleeps = [];
  const notices = new Map();
  if (persisted) notices.set(1, persisted);
  const state = { objid: 1, hostname: 'apollo', currentIp: '203.0.113.25', previousIp: '203.0.113.10' };
  const youtube = createYouTubeApi({ apiKey: KEY, apiKeyEnv: 'API_KEY2', maxAttempts: 1,
    accounting: createApiAccounting({ clock: () => now }), client: { async get(url, config) {
      calls.push({ url, config });
      assert.ok(outcomes.length, 'Unexpected HTTP request');
      const outcome = outcomes.shift();
      if (outcome) throw outcome;
      return { data: { items: [] } };
    } } });
  const ipMonitor = {
    getState: () => ({ ...state }), getIpContext: () => ({ currentIp: state.currentIp }),
    async observe() { if (change) { state.objid = 2; state.currentIp = '203.0.113.30'; } },
    async recordApiResult() {},
    async getAuthorizationNotice() { return notices.get(state.objid); },
    async markAuthorizationNotice(key, restored) {
      assert.equal(key, 'API_KEY2');
      notices.set(state.objid, { required_date: true, restored_date: restored });
    }
  };
  const service = createAuthorizationWait({ youtube, ipMonitor, intervalSeconds: 300,
    notifications: { async sendMail(subject, message) { mail.push({ subject, message }); return { success: true }; } },
    sleepFunction: async ms => { sleeps.push(ms); assert.ok(sleeps.length < 10); if (quotaReset) now += ms; },
    logger: { warn() {}, info() {} } });
  const request = () => service.request('playlistItems.list', { playlistId: 'UU_TEST' }, { channelId: CHANNEL });
  return { youtube, request, calls, mail, sleeps, notices };
}

test('recovers actual API restriction and resumes the original endpoint', async () => {
  const s = setup([blocked, blocked, null, null]);

  assert.equal((await s.request()).success, true);
  assert.equal(s.youtube.getGlobalFailure(), null);
  assert.equal(s.calls.length, 4);

  const original = s.calls[0];
  const resumed = s.calls[3];

  const { validateStatus: originalValidator, ...originalConfig } = original.config;
  const { validateStatus: resumedValidator, ...resumedConfig } = resumed.config;

  assert.equal(original.url, resumed.url);
  assert.deepEqual(originalConfig, resumedConfig);

  for (const status of [199, 200, 204, 299, 300, 400, 403, 429, 500]) {
    const expected = status >= 200 && status < 300;

    assert.equal(originalValidator(status), expected);
    assert.equal(resumedValidator(status), expected);
  }

  assert.equal(s.youtube.getSummary().totals.attempts, 4);
  assert.match(s.mail[0].subject, /API_KEY2/);
  assert.ok(!JSON.stringify(s.mail).includes(KEY));
});

test('waits through general quota exhaustion and resumes after Pacific midnight', async () => {
  const s = setup([blocked, quota, null, null], { quotaReset: true });
  assert.equal((await s.request()).success, true);
  assert.equal(s.youtube.getSummary().quotas.general.resetCount, 1);
  assert.equal(s.calls.length, 4);
});

test('notifies again for a new IP event during waiting', async () => {
  const s = setup([blocked, blocked, null, null], { change: true });
  assert.equal((await s.request()).success, true);
  assert.equal(s.mail.filter(m => /authorization required/.test(m.subject)).length, 2);
  assert.match(s.mail[1].message, /203\.0\.113\.30/);
});

test('does not repeat an authorization notice already persisted', async () => {
  const s = setup([blocked, null, null], { persisted: { required_date: true, restored_date: null } });
  assert.equal((await s.request()).success, true);
  assert.equal(s.mail.length, 1);
  assert.match(s.mail[0].subject, /authorization restored/);
});

test('recovers a pending restoration notice after restart', async () => {
  const s = setup([null], { persisted: { required_date: true, restored_date: null } });
  assert.equal((await s.request()).success, true);
  assert.equal(s.mail.length, 1);
  assert.equal(s.notices.get(1).restored_date, true);
});
