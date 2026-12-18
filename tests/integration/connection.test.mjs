import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { executeSQL, closeAllPools } from '../../db/connection.mjs';
import { YOUTUBE_DB, INFRASTRUCTURE_DB } from '../../db/config.mjs';

after(async () => {
  await closeAllPools();
});

test('connects to the configured YouTube database', async () => {
  const SQL = 'SELECT DATABASE() AS database_name';
  const result = await executeSQL(SQL, YOUTUBE_DB.database, YOUTUBE_DB.source);

  assert.equal(result.success, true);
  assert.equal(result.rowCount, 1);

  assert.equal(result.data[0].database_name, YOUTUBE_DB.database);
});

test('returns the MySQL server version', async (t) => {
  const SQL = 'SELECT VERSION() AS server_version';

  const result = await executeSQL(SQL, YOUTUBE_DB.database, YOUTUBE_DB.source);

  assert.equal(result.success, true);
  assert.equal(result.rowCount, 1);
  assert.ok(result.data[0].server_version);

  t.diagnostic(`MySQL version: ${result.data[0].server_version}`);
});

test('supports parameterized SQL queries', async () => {
  const SQL = 'SELECT ? AS test_value';

  const result = await executeSQL(SQL, YOUTUBE_DB.database, YOUTUBE_DB.source, ['connection-test']);

  assert.equal(result.success, true);
  assert.equal(result.rowCount, 1);
  assert.equal(result.data[0].test_value, 'connection-test');
});

test('retrieves automatically updated channels', async (t) => {
  const SQL = `
    SELECT
      objid,
      owner_name,
      channel_id,
      playlist_id
    FROM youtube_channel_owners
    WHERE auto_update = 1
    ORDER BY objid
  `;

  const result = await executeSQL(SQL, YOUTUBE_DB.database, YOUTUBE_DB.source);

  assert.equal(result.success, true);
  assert.ok(Array.isArray(result.data));
  assert.equal(result.rowCount, result.data.length);
  assert.ok(result.rowCount > 0);

  t.diagnostic(`Automatically updated channels: ${result.rowCount}`);
});

test('accesses the public IP history table', async () => {
  const SQL = `
    SELECT
      objid,
      hostname,
      ip_address,
      previous_ip_address,
      last_observed,
      last_api_success,
      notification_date
    FROM public_ip_history
    ORDER BY objid DESC
    LIMIT 1
  `;

  const result = await executeSQL(SQL, INFRASTRUCTURE_DB.database, INFRASTRUCTURE_DB.source);

  assert.equal(result.success, true);
  assert.equal(result.rowCount, 1);
  assert.ok(result.data[0].hostname);
  assert.ok(result.data[0].ip_address);
});

test('returns an empty result for a nonmatching query', async () => {
  const SQL = `
    SELECT objid
    FROM youtube_channel_owners
    WHERE 1 = 0
  `;

  const result = await executeSQL(SQL, YOUTUBE_DB.database, YOUTUBE_DB.source);

  assert.equal(result.success, true);
  assert.equal(result.rowCount, 0);
  assert.deepEqual(result.data, []);
});

test('rejects an unsupported database source', async () => {
  const SQL = 'SELECT 1';

  await assert.rejects(
    () => executeSQL(SQL, YOUTUBE_DB.database, 999),
    /No pool config for dbsrc 999/
  );
});
