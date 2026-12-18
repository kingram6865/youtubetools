import { executeSQL } from './connection.mjs';
import { INFRASTRUCTURE_DB } from './config.mjs';

const { database, source } = INFRASTRUCTURE_DB;

async function query(sql, params = []) {
  const result = await executeSQL(sql, database, source, params);

  if (!result.success) throw new Error(result.message ?? 'Public IP history database operation failed');

  return result;
}

export async function getLatestIpRecord(hostname) {
  const SQL = `
    SELECT objid, hostname, ip_address, previous_ip_address,
           entry_date, last_observed, last_api_success, notification_date
    FROM public_ip_history
    WHERE hostname = ?
    ORDER BY objid DESC
    LIMIT 1
  `;

  const result = await query(SQL, [hostname]);

  return result.data[0] ?? null;
}

export async function getLastSuccessfulIp(hostname) {
  const SQL = `
    SELECT ip_address
    FROM public_ip_history
    WHERE hostname = ?
      AND last_api_success IS NOT NULL
    ORDER BY last_api_success DESC, objid DESC
    LIMIT 1
  `;

  const result = await query(SQL, [hostname]);

  return result.data[0]?.ip_address ?? null;
}

export async function insertIpRecord(hostname, ipAddress, previousIpAddress = null) {
  const SQL = `
    INSERT INTO public_ip_history (
      hostname, ip_address, previous_ip_address, last_observed
    )
    VALUES (?, ?, ?, UTC_TIMESTAMP())
  `;

  const result = await query(SQL, [hostname, ipAddress, previousIpAddress]);

  return result.insertId;
}

export async function updateLastObserved(objid) {
  const SQL = `
    UPDATE public_ip_history
    SET last_observed = UTC_TIMESTAMP()
    WHERE objid = ?
  `;

  return query(SQL, [objid]);
}

export async function updateLastApiSuccess(objid) {
  const SQL = `
    UPDATE public_ip_history
    SET last_api_success = UTC_TIMESTAMP()
    WHERE objid = ?
  `;

  return query(SQL, [objid]);
}

export async function updateNotificationDate(objid) {
  const SQL = `
    UPDATE public_ip_history
    SET notification_date = UTC_TIMESTAMP()
    WHERE objid = ?
  `;

  return query(SQL, [objid]);
}

export async function getAuthorizationNotice(objid, keyName) {
  const SQL = `SELECT required_date, restored_date FROM public_ip_authorization
    WHERE ip_history_id = ? AND api_key_env = ?`;
  const result = await query(SQL, [objid, keyName]);
  return result.data[0] ?? null;
}

export async function markAuthorizationRequired(objid, keyName) {
  const SQL = `INSERT INTO public_ip_authorization (ip_history_id, api_key_env, required_date)
    VALUES (?, ?, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE required_date = UTC_TIMESTAMP(), restored_date = NULL`;
  return query(SQL, [objid, keyName]);
}

export async function markAuthorizationRestored(objid, keyName) {
  const SQL = `UPDATE public_ip_authorization SET restored_date = UTC_TIMESTAMP()
    WHERE ip_history_id = ? AND api_key_env = ?`;
  return query(SQL, [objid, keyName]);
}
