import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicIpMonitor, lookupPublicIp } from '../../services/publicIpMonitor.mjs';

const HOSTNAME = 'apollo';
const OLD_IP = '203.0.113.10';
const NEW_IP = '203.0.113.25';

const SUCCESS = Object.freeze({ success: true, skipped: false, error: null });

const RESTRICTED = Object.freeze({
  success: false, skipped: false, error: { category: 'IP_RESTRICTION' }
});

const SUSPECTED = Object.freeze({
  success: false, skipped: false, error: { category: 'SUSPECTED_IP_RESTRICTION' }
});

function setup({
  latest = null,
  currentIp = NEW_IP,
  lastSuccessfulIp = OLD_IP,
  lookupFails = false,
  notificationFails = false,
  databaseFails = false
} = {}) {
  const calls = { inserts: [], observations: [], successes: [], notifications: [], mail: [], warnings: [] };

  const repository = {
    async getLatestIpRecord(hostname) {
      assert.equal(hostname, HOSTNAME);
      if (databaseFails) throw new Error('Database unavailable');
      return latest;
    },

    async getLastSuccessfulIp() {
      return lastSuccessfulIp;
    },

    async insertIpRecord(hostname, ip, previous = null) {
      calls.inserts.push({ hostname, ip, previous });
      return 100;
    },

    async updateLastObserved(objid) {
      calls.observations.push(objid);
    },

    async updateLastApiSuccess(objid) {
      calls.successes.push(objid);
    },

    async updateNotificationDate(objid) {
      calls.notifications.push(objid);
    }
  };

  const notifications = {
    async sendMail(subject, message) {
      calls.mail.push({ subject, message });
      if (notificationFails) throw new Error('Mail unavailable');
      return { success: true };
    }
  };

  const monitor = createPublicIpMonitor({
    hostname: HOSTNAME,
    repository,
    notifications,
    logger: { warn: message => calls.warnings.push(message) },
    lookupIp: async () => {
      if (lookupFails) throw new Error('IP lookup unavailable');
      return currentIp;
    }
  });

  return { monitor, calls };
}

test('retrieves and validates a public IPv4 address', async () => {
  const client = {
    async get(url, config) {
      assert.equal(url, 'https://ifconfig.me/ip');
      assert.equal(config.family, 4);
      assert.equal(config.timeout, 10000);
      assert.equal(config.proxy, false);
      return { data: `${NEW_IP}\n` };
    }
  };

  assert.equal(await lookupPublicIp(client), NEW_IP);
});

test('rejects an invalid public IP response', async () => {
  const client = { get: async () => ({ data: '<html>Invalid response</html>' }) };

  await assert.rejects(() => lookupPublicIp(client), /invalid IPv4/i);
});

test('rejects an IPv6 response when IPv4 is required', async () => {
  const client = { get: async () => ({ data: '2001:db8::1' }) };

  await assert.rejects(() => lookupPublicIp(client), /invalid IPv4/i);
});

test('establishes an initial IP baseline without notification', async () => {
  const { monitor, calls } = setup({ latest: null, lastSuccessfulIp: null });

  const state = await monitor.observe();

  assert.equal(state.baseline, true);
  assert.equal(state.changed, false);
  assert.equal(state.observationSuccessful, true);
  assert.equal(state.notificationPending, false);
  assert.equal(state.objid, 100);
  assert.equal(calls.inserts.length, 1);
  assert.equal(calls.mail.length, 0);
});

test('updates the existing history record when the IP remains unchanged', async () => {
  const latest = { objid: 10, ip_address: NEW_IP, previous_ip_address: null };
  const { monitor, calls } = setup({ latest });

  const state = await monitor.observe();

  assert.equal(state.changed, false);
  assert.equal(state.objid, 10);
  assert.deepEqual(calls.observations, [10]);
  assert.equal(calls.inserts.length, 0);
});

test('inserts a new history record when the IP changes', async () => {
  const latest = { objid: 10, ip_address: OLD_IP };
  const { monitor, calls } = setup({ latest });

  const state = await monitor.observe();

  assert.equal(state.changed, true);
  assert.equal(state.notificationPending, true);
  assert.equal(state.previousIp, OLD_IP);
  assert.equal(state.currentIp, NEW_IP);

  assert.deepEqual(calls.inserts, [{ hostname: HOSTNAME, ip: NEW_IP, previous: OLD_IP }]);
});

test('records a new event when a previously used IP returns', async () => {
  const latest = { objid: 10, ip_address: NEW_IP, previous_ip_address: OLD_IP };
  const { monitor, calls } = setup({ latest, currentIp: OLD_IP });

  const state = await monitor.observe();

  assert.equal(state.changed, true);
  assert.equal(state.currentIp, OLD_IP);
  assert.equal(state.previousIp, NEW_IP);
  assert.equal(calls.inserts.length, 1);
});

test('provides current and historical IP context to the API service', async () => {
  const latest = { objid: 10, ip_address: OLD_IP };
  const { monitor } = setup({ latest });

  await monitor.observe();

  assert.deepEqual(monitor.getIpContext(), {
    currentIp: NEW_IP, previousIp: OLD_IP, lastSuccessfulIp: OLD_IP
  });
});

test('continues without a database write when IP lookup fails', async () => {
  const { monitor, calls } = setup({ lookupFails: true });

  const state = await monitor.observe();

  assert.equal(state.observationSuccessful, false);
  assert.equal(calls.inserts.length, 0);
  assert.equal(calls.warnings.length, 1);
});

test('handles an unavailable IP history database', async () => {
  const { monitor, calls } = setup({ databaseFails: true });

  const state = await monitor.observe();

  assert.equal(state.observationSuccessful, false);
  assert.equal(calls.warnings.length, 1);
});

test('records successful API access against the observed IP event', async () => {
  const { monitor, calls } = setup();

  await monitor.observe();
  await monitor.recordApiResult(SUCCESS);

  assert.deepEqual(calls.successes, [100]);
  assert.equal(monitor.getState().apiSuccessful, true);
});

test('does not repeatedly update API success within the same execution', async () => {
  const { monitor, calls } = setup();

  await monitor.observe();
  await monitor.recordApiResult(SUCCESS);
  await monitor.recordApiResult(SUCCESS);

  assert.deepEqual(calls.successes, [100]);
});

test('does not record successful API access after an IP restriction', async () => {
  const { monitor, calls } = setup();

  await monitor.observe();
  await monitor.recordApiResult(RESTRICTED);

  assert.equal(calls.successes.length, 0);
});

test('notifies the owner when the IP changes but API access succeeds', async () => {
  const { monitor, calls } = setup({ latest: { objid: 10, ip_address: OLD_IP } });

  await monitor.observe();
  await monitor.recordApiResult(SUCCESS);

  assert.equal(calls.mail.length, 1);
  assert.match(calls.mail[0].message, /confirmed successful/);
  assert.match(calls.mail[0].message, /203\.0\.113\.25/);
  assert.deepEqual(calls.notifications, [100]);
});

test('reports a confirmed IP restriction in the notification', async () => {
  const { monitor, calls } = setup({ latest: { objid: 10, ip_address: OLD_IP } });

  await monitor.observe();
  await monitor.recordApiResult(RESTRICTED);

  assert.match(calls.mail[0].message, /explicit IP restriction/);
  assert.deepEqual(calls.notifications, [100]);
});

test('distinguishes a suspected IP restriction from a confirmed restriction', async () => {
  const { monitor, calls } = setup({ latest: { objid: 10, ip_address: OLD_IP } });

  await monitor.observe();
  await monitor.recordApiResult(SUSPECTED);

  assert.match(calls.mail[0].message, /IP restriction is suspected/);
});

test('does not send duplicate notifications within an execution', async () => {
  const { monitor, calls } = setup({ latest: { objid: 10, ip_address: OLD_IP } });

  await monitor.observe();
  await monitor.recordApiResult(RESTRICTED);
  await monitor.recordApiResult(RESTRICTED);

  assert.equal(calls.mail.length, 1);
  assert.equal(calls.notifications.length, 1);
});

test('does not notify again for an already notified IP event', async () => {
  const latest = {
    objid: 10,
    ip_address: NEW_IP,
    previous_ip_address: OLD_IP,
    notification_date: '2026-12-17 15:00:00'
  };

  const { monitor, calls } = setup({ latest });

  await monitor.observe();
  await monitor.recordApiResult(RESTRICTED);

  assert.equal(calls.mail.length, 0);
});

test('retries a pending notification from an earlier execution', async () => {
  const latest = {
    objid: 10, ip_address: NEW_IP, previous_ip_address: OLD_IP, notification_date: null
  };

  const { monitor, calls } = setup({ latest });

  await monitor.observe();
  await monitor.recordApiResult(SUCCESS);

  assert.equal(calls.mail.length, 1);
  assert.deepEqual(calls.notifications, [10]);
});

test('preserves pending notification state when mail delivery fails', async () => {
  const latest = { objid: 10, ip_address: OLD_IP };
  const { monitor, calls } = setup({ latest, notificationFails: true });

  await monitor.observe();
  await monitor.recordApiResult(RESTRICTED);

  assert.equal(monitor.getState().notificationPending, true);
  assert.equal(calls.notifications.length, 0);
  assert.equal(calls.warnings.length, 1);
});

test('does not treat a skipped API request as an access test', async () => {
  const { monitor, calls } = setup({ latest: { objid: 10, ip_address: OLD_IP } });

  await monitor.observe();
  await monitor.recordApiResult({ success: false, skipped: true });

  assert.equal(calls.successes.length, 0);
  assert.equal(calls.mail.length, 0);
  assert.equal(monitor.getState().notificationPending, true);
});

test('does not expose mutable internal IP monitoring state', async () => {
  const { monitor } = setup();

  const state = await monitor.observe();

  state.currentIp = '192.0.2.99';

  assert.equal(monitor.getState().currentIp, NEW_IP);
});
