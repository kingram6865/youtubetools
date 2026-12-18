import axios from 'axios';
import { hostname as getHostname } from 'node:os';
import { isIPv4 } from 'node:net';
import * as ipHistory from '../db/publicIpHistory.mjs';
import { createNotificationService } from './notifications.mjs';

const IP_LOOKUP_URL = 'https://ifconfig.me/ip';
const IP_LOOKUP_TIMEOUT = 10000;

export async function lookupPublicIp(client = axios) {
  const response = await client.get(IP_LOOKUP_URL, {
    timeout: IP_LOOKUP_TIMEOUT,
    family: 4,
    maxRedirects: 0,
    proxy: false,
    responseType: 'text'
  });

  const ipAddress = String(response.data ?? '').trim();

  if (!isIPv4(ipAddress)) throw new Error('Public IP lookup returned an invalid IPv4 address');

  return ipAddress;
}

function createEmptyState(hostname) {
  return {
    hostname,
    objid: null,
    currentIp: null,
    previousIp: null,
    lastSuccessfulIp: null,
    changed: false,
    baseline: false,
    notificationPending: false,
    observationSuccessful: false,
    apiSuccessful: false
  };
}

function describeApiResult(result) {
  if (result?.success) return 'YouTube API access confirmed successful';

  switch (result?.error?.category) {
    case 'IP_RESTRICTION':
      return 'YouTube API access rejected by an explicit IP restriction';

    case 'SUSPECTED_IP_RESTRICTION':
      return 'YouTube API access denied; an IP restriction is suspected';

    case 'DAILY_QUOTA_EXCEEDED':
      return 'YouTube API quota exhausted; successful access could not be confirmed';

    default:
      return `YouTube API access not confirmed: ${result?.error?.category ?? 'UNKNOWN'}`;
  }
}

function buildNotification(state, result) {
  const keyName = result?.error?.apiKeyEnv ?? 'YouTube API';
  const subject = `[YouTube Updater] ${keyName} public IP changed on ${state.hostname}`;

  const message = [
    'The YouTube channel updater detected a public IPv4 address change.',
    '',
    `Hostname: ${state.hostname}`,
    `API key environment variable: ${keyName}`,
    `Previous IP: ${state.previousIp ?? 'Unknown'}`,
    `Current IP: ${state.currentIp}`,
    `Last successful API IP: ${state.lastSuccessfulIp ?? 'Unknown'}`,
    `History record: ${state.objid}`,
    `API status: ${describeApiResult(result)}`,
    '',
    'If access is restricted, review the authorized IP addresses for the YouTube API key.'
  ].join('\n');

  return { subject, message };
}

export function createPublicIpMonitor({
  hostname = getHostname(),
  lookupIp = lookupPublicIp,
  repository = ipHistory,
  notifications = createNotificationService(),
  logger = console
} = {}) {
  let state = createEmptyState(hostname);

  function getState() {
    return structuredClone(state);
  }

  function getIpContext() {
    return {
      currentIp: state.currentIp,
      previousIp: state.previousIp,
      lastSuccessfulIp: state.lastSuccessfulIp
    };
  }

  async function observe() {
    state = createEmptyState(hostname);

    try {
      const currentIp = await lookupIp();

      if (!isIPv4(currentIp)) throw new Error('Invalid public IPv4 address');

      const latest = await repository.getLatestIpRecord(hostname);
      const lastSuccessfulIp = await repository.getLastSuccessfulIp(hostname);

      state.currentIp = currentIp;
      state.lastSuccessfulIp = lastSuccessfulIp;

      if (!latest) {
        state.objid = await repository.insertIpRecord(hostname, currentIp);
        state.baseline = true;
      } else if (latest.ip_address !== currentIp) {
        state.previousIp = latest.ip_address;
        state.objid = await repository.insertIpRecord(hostname, currentIp, latest.ip_address);
        state.changed = true;
        state.notificationPending = true;
      } else {
        state.objid = latest.objid;
        state.previousIp = latest.previous_ip_address;
        state.notificationPending = Boolean(latest.previous_ip_address && !latest.notification_date);

        await repository.updateLastObserved(state.objid);
      }

      state.observationSuccessful = true;

      return getState();
    } catch (error) {
      state.observationSuccessful = false;

      logger.warn(`[public-ip] Observation failed: ${error.message}`);

      return getState();
    }
  }

  async function recordApiResult(result, { notify = true } = {}) {
    if (!state.observationSuccessful || !state.objid || result?.skipped) return getState();

    if (result?.success && !state.apiSuccessful) {
      try {
        await repository.updateLastApiSuccess(state.objid);
        state.apiSuccessful = true;
      } catch (error) {
        logger.warn(`[public-ip] Failed to record API success: ${error.message}`);
      }
    }

    if (!notify || !state.notificationPending) return getState();

    const { subject, message } = buildNotification(state, result);

    try {
      const notification = await notifications.sendMail(subject, message);

      if (!notification?.success) throw new Error('Notification service did not confirm success');

      await repository.updateNotificationDate(state.objid);

      state.notificationPending = false;
    } catch (error) {
      logger.warn(`[public-ip] Notification failed: ${error.message}`);
    }

    return getState();
  }

  async function getAuthorizationNotice(keyName) {
    if (!state.observationSuccessful || !state.objid) return null;
    return repository.getAuthorizationNotice(state.objid, keyName);
  }

  async function markAuthorizationNotice(keyName, restored = false) {
    if (!state.observationSuccessful || !state.objid) return;
    if (restored) {
      await repository.markAuthorizationRestored(state.objid, keyName);
    } else {
      await repository.markAuthorizationRequired(state.objid, keyName);
      await repository.updateNotificationDate(state.objid);
      state.notificationPending = false;
    }
  }

  return Object.freeze({ observe, recordApiResult, getIpContext, getState,
    getAuthorizationNotice, markAuthorizationNotice });
}
