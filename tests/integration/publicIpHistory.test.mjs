import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { executeSQL, closeAllPools } from '../../db/connection.mjs';
import { INFRASTRUCTURE_DB } from '../../db/config.mjs';

import {
  getLatestIpRecord,
  getLastSuccessfulIp,
  insertIpRecord,
  updateLastObserved,
  updateLastApiSuccess,
  updateNotificationDate
} from '../../db/publicIpHistory.mjs';

const HOSTNAME = `integration-test-${randomUUID()}`;
const OLD_IP = '203.0.113.10';
const NEW_IP = '203.0.113.25';

const { database, source } = INFRASTRUCTURE_DB;

after(async () => {
  try {
    const SQL = 'DELETE FROM public_ip_history WHERE hostname = ?';
    const result = await executeSQL(SQL, database, source, [HOSTNAME]);

    assert.equal(result.success, true);
  } finally {
    await closeAllPools();
  }
});

test('validates the complete public IP history database lifecycle', async t => {
  let firstId;
  let secondId;

  await t.test('returns null when no history exists', async () => {
    assert.equal(await getLatestIpRecord(HOSTNAME), null);
    assert.equal(await getLastSuccessfulIp(HOSTNAME), null);
  });

  await t.test('inserts an initial public IP history record', async () => {
    firstId = await insertIpRecord(HOSTNAME, OLD_IP);

    assert.ok(firstId);

    const record = await getLatestIpRecord(HOSTNAME);

    assert.equal(record.objid, firstId);
    assert.equal(record.ip_address, OLD_IP);
    assert.equal(record.previous_ip_address, null);
    assert.ok(record.last_observed);
  });

  await t.test('updates the last observed timestamp', async () => {
    const result = await updateLastObserved(firstId);

    assert.equal(result.success, true);
    assert.ok((await getLatestIpRecord(HOSTNAME)).last_observed);
  });

  await t.test('records successful API access', async () => {
    await updateLastApiSuccess(firstId);

    const record = await getLatestIpRecord(HOSTNAME);

    assert.ok(record.last_api_success);
    assert.equal(await getLastSuccessfulIp(HOSTNAME), OLD_IP);
  });

  await t.test('inserts a new history record following an IP change', async () => {
    secondId = await insertIpRecord(HOSTNAME, NEW_IP, OLD_IP);

    const record = await getLatestIpRecord(HOSTNAME);

    assert.notEqual(firstId, secondId);
    assert.equal(record.objid, secondId);
    assert.equal(record.ip_address, NEW_IP);
    assert.equal(record.previous_ip_address, OLD_IP);
    assert.equal(record.last_api_success, null);
    assert.equal(await getLastSuccessfulIp(HOSTNAME), OLD_IP);
  });

  await t.test('records successful notification delivery', async () => {
    await updateNotificationDate(secondId);

    const record = await getLatestIpRecord(HOSTNAME);

    assert.ok(record.notification_date);
  });

  await t.test('identifies the new IP as the most recently successful IP', async () => {
    await updateLastApiSuccess(secondId);

    assert.equal(await getLastSuccessfulIp(HOSTNAME), NEW_IP);
  });
});
