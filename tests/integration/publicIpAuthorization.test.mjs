import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { executeSQL, closeAllPools } from '../../db/connection.mjs';
import { INFRASTRUCTURE_DB } from '../../db/config.mjs';

import {
  insertIpRecord,
  getAuthorizationNotice,
  markAuthorizationRequired,
  markAuthorizationRestored
} from '../../db/publicIpHistory.mjs';

const { database, source } = INFRASTRUCTURE_DB;

const HOSTNAME = `integration-auth-${randomUUID()}`;
const FIRST_IP = '203.0.113.10';
const SECOND_IP = '203.0.113.25';

const KEY_A = 'TEST_API_KEY1';
const KEY_B = 'TEST_API_KEY2';

async function query(sql, params = []) {
  const result = await executeSQL(sql, database, source, params);

  assert.equal(result.success, true, result.message);

  return result;
}

test('validates the complete public IP authorization database lifecycle', async t => {
  let firstId;
  let secondId;

  t.after(async () => {
    try {
      const SQL = `
        DELETE a
        FROM public_ip_authorization a
        INNER JOIN public_ip_history h ON h.objid = a.ip_history_id
        WHERE h.hostname = ?
      `;

      await query(SQL, [HOSTNAME]);
      await query('DELETE FROM public_ip_history WHERE hostname = ?', [HOSTNAME]);
    } finally {
      await closeAllPools();
    }
  });

  await t.test('creates isolated public IP history records', async () => {
    firstId = await insertIpRecord(HOSTNAME, FIRST_IP);
    secondId = await insertIpRecord(HOSTNAME, SECOND_IP, FIRST_IP);

    assert.ok(firstId > 0);
    assert.ok(secondId > firstId);
  });

  await t.test('returns null when no authorization notice exists', async () => {
    const notice = await getAuthorizationNotice(firstId, KEY_A);

    assert.equal(notice, null);
  });

  await t.test('persists an authorization-required notification', async () => {
    await markAuthorizationRequired(firstId, KEY_A);

    const notice = await getAuthorizationNotice(firstId, KEY_A);

    assert.ok(notice);
    assert.ok(notice.required_date);
    assert.equal(notice.restored_date, null);
  });

  await t.test('persists an authorization-restored notification', async () => {
    await markAuthorizationRestored(firstId, KEY_A);

    const notice = await getAuthorizationNotice(firstId, KEY_A);

    assert.ok(notice.required_date);
    assert.ok(notice.restored_date);
  });

  await t.test('reopens authorization tracking after another restriction', async () => {
    await markAuthorizationRequired(firstId, KEY_A);

    const notice = await getAuthorizationNotice(firstId, KEY_A);

    assert.ok(notice.required_date);
    assert.equal(notice.restored_date, null);
  });

  await t.test('maintains one authorization record per IP event and API key', async () => {
    await markAuthorizationRequired(firstId, KEY_A);
    await markAuthorizationRequired(firstId, KEY_A);

    const SQL = `
      SELECT COUNT(*) AS record_count
      FROM public_ip_authorization
      WHERE ip_history_id = ?
        AND api_key_env = ?
    `;

    const result = await query(SQL, [firstId, KEY_A]);

    assert.equal(Number(result.data[0].record_count), 1);
  });

  await t.test('isolates authorization state between different API keys', async () => {
    assert.equal(await getAuthorizationNotice(firstId, KEY_B), null);

    await markAuthorizationRequired(firstId, KEY_B);
    await markAuthorizationRestored(firstId, KEY_B);

    const noticeA = await getAuthorizationNotice(firstId, KEY_A);
    const noticeB = await getAuthorizationNotice(firstId, KEY_B);

    assert.equal(noticeA.restored_date, null);
    assert.ok(noticeB.restored_date);
  });

  await t.test('isolates authorization state between different IP events', async () => {
    assert.equal(await getAuthorizationNotice(secondId, KEY_A), null);

    await markAuthorizationRequired(secondId, KEY_A);
    await markAuthorizationRestored(secondId, KEY_A);

    const firstNotice = await getAuthorizationNotice(firstId, KEY_A);
    const secondNotice = await getAuthorizationNotice(secondId, KEY_A);

    assert.equal(firstNotice.restored_date, null);
    assert.ok(secondNotice.restored_date);
  });

  await t.test('does not create a restoration record without a required notice', async () => {
    await markAuthorizationRestored(secondId, KEY_B);

    assert.equal(await getAuthorizationNotice(secondId, KEY_B), null);
  });

  await t.test('preserves authorization records across database pool reconnection', async () => {
    await closeAllPools();

    const notice = await getAuthorizationNotice(secondId, KEY_A);

    assert.ok(notice);
    assert.ok(notice.required_date);
    assert.ok(notice.restored_date);
  });

  await t.test('stores the expected number of independent authorization records', async () => {
    const SQL = `
      SELECT COUNT(*) AS record_count
      FROM public_ip_authorization
      WHERE ip_history_id IN (?, ?)
    `;

    const result = await query(SQL, [firstId, secondId]);

    assert.equal(Number(result.data[0].record_count), 3);
  });
});
