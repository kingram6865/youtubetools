import { setTimeout as sleep } from 'node:timers/promises';
import { createNotificationService } from './notifications.mjs';

const DEFAULT_INTERVAL_SECONDS = 300;

const IP_RESTRICTIONS = new Set(['IP_RESTRICTION', 'SUSPECTED_IP_RESTRICTION']);

export function isIpRestriction(error) {
  return IP_RESTRICTIONS.has(error?.category);
}

export function createAuthorizationWait({
  youtube,
  ipMonitor,
  notifications = createNotificationService(),
  intervalSeconds = Number(process.env.YOUTUBE_AUTH_WAIT_INTERVAL_SECONDS ?? DEFAULT_INTERVAL_SECONDS),
  sleepFunction = sleep,
  logger = console
} = {}) {
  if (typeof youtube?.request !== 'function') throw new TypeError('YouTube API service is required');
  if (typeof youtube?.checkAuthorization !== 'function') throw new TypeError('Authorization check is required');
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < 1 || intervalSeconds > 2147483) {
    throw new TypeError('Invalid authorization check interval');
  }

  const interval = intervalSeconds * 1000;
  let waiting = null;
  const pendingRecovery = new Map();

  async function readNotice(keyName) {
    try { return await ipMonitor.getAuthorizationNotice?.(keyName); }
    catch (error) { logger.warn(`[authorization] Notice lookup failed: ${error.message}`); return null; }
  }

  async function saveNotice(keyName, restored) {
    try { await ipMonitor.markAuthorizationNotice?.(keyName, restored); }
    catch (error) { logger.warn(`[authorization] Notice persistence failed: ${error.message}`); }
  }

  async function notify(subject, message) {
    try {
      const result = await notifications.sendMail(subject, message);
      if (!result?.success) throw new Error('Notification was not confirmed');
      return true;
    } catch (error) {
      logger.warn(`[authorization] Notification failed: ${error.message}`);
      return false;
    }
  }

  async function waitForAuthorization(initialError, channelId) {
    const keyName = initialError.apiKeyEnv ?? 'Unknown';
    const notified = new Set();
    let attempts = 0;

    logger.warn(`[authorization] ${keyName} rejected. Waiting indefinitely for authorization.`);

    while (true) {
      const state = ipMonitor.getState();

      const event = state.objid ?? state.currentIp;
      const persisted = await readNotice(keyName);
      if (persisted?.required_date && !persisted.restored_date) notified.add(event);

      if (!notified.has(event)) {
        const subject = `[YouTube Updater] ${keyName} authorization required on ${state.hostname}`;

        const message = [
          `API key environment variable: ${keyName}`,
          `Hostname: ${state.hostname}`,
          `Current IP: ${state.currentIp ?? 'Unknown'}`,
          `Previous IP: ${state.previousIp ?? 'Unknown'}`,
          `Last successful IP: ${state.lastSuccessfulIp ?? 'Unknown'}`,
          `HTTP status: ${initialError.httpStatus ?? 'Unknown'}`,
          `Google reason: ${initialError.googleReason ?? 'Unknown'}`,
          `Classification: ${initialError.category}`,
          '',
          'Normal channel processing has been suspended.',
          `Authorization will be checked every ${intervalSeconds} seconds.`,
          'The updater will wait indefinitely until authorization is restored.',
          '',
          `Authorize the current public IP for the API key associated with ${keyName}.`
        ].join('\n');

        if (await notify(subject, message)) {
          notified.add(event);
          await saveNotice(keyName, false);
        }
      }

      await sleepFunction(interval);

      await ipMonitor.observe();
      youtube.setIpContext(ipMonitor.getIpContext());

      const result = await youtube.checkAuthorization(channelId);

      if (!result.skipped) attempts++;

      if (result.success) {
        await ipMonitor.recordApiResult(result, { notify: false });

        const recovered = ipMonitor.getState();

        youtube.setIpContext({
          ...ipMonitor.getIpContext(),
          lastSuccessfulIp: recovered.currentIp
        });

        const subject = `[YouTube Updater] ${keyName} authorization restored on ${recovered.hostname}`;

        const message = [
          `API key environment variable: ${keyName}`,
          `Hostname: ${recovered.hostname}`,
          `Current IP: ${recovered.currentIp ?? 'Unknown'}`,
          `Authorization checks: ${attempts}`,
          '',
          'YouTube API authorization has been restored.',
          'Normal channel processing will now resume.'
        ].join('\n');

        if (await notify(subject, message)) {
          await saveNotice(keyName, true);
        } else {
          pendingRecovery.set(keyName, { subject, message, event: recovered.objid ?? recovered.currentIp });
        }

        logger.info(`[authorization] ${keyName} restored after ${attempts} checks`);

        return result;
      }

      if (['INVALID_API_KEY', 'AUTHENTICATION_FAILED', 'REQUEST_CANCELED'].includes(result.error?.category)) {
        return result;
      }

      logger.warn(`[authorization] Check ${attempts}: ${result.error?.category ?? 'UNKNOWN_ERROR'}`);
    }
  }

  async function request(endpoint, params = {}, context = {}) {
    if (waiting) {
      const recovery = await waiting;
      if (!recovery.success) return recovery;
    }

    let result = await youtube.request(endpoint, params, context);

    while (isIpRestriction(result.error)) {
      const channelId = context.channelId ?? context.channelIds?.[0];

      if (!channelId) throw new Error('Authorization recovery requires a known channel identifier');

      if (!waiting) {
        waiting = waitForAuthorization(result.error, channelId).finally(() => { waiting = null; });
      }

      const recovery = await waiting;

      if (!recovery.success) return recovery;

      result = await youtube.request(endpoint, params, context);
    }

    if (result.success) {
      const state = ipMonitor.getState();
      const key = youtube.apiKeyEnv;
      if (key && !pendingRecovery.has(key)) {
        const persisted = await readNotice(key);
        if (persisted?.required_date && !persisted.restored_date) {
          pendingRecovery.set(key, {
            subject: `[YouTube Updater] ${key} authorization restored on ${state.hostname}`,
            message: `API key environment variable: ${key}\nCurrent IP: ${state.currentIp}\nAPI access restored.`,
            event: state.objid ?? state.currentIp
          });
        }
      }
      for (const [keyName, notice] of pendingRecovery) {
        if (notice.event !== (state.objid ?? state.currentIp)) continue;
        if (await notify(notice.subject, notice.message)) {
          await saveNotice(keyName, true);
          pendingRecovery.delete(keyName);
        }
      }
    }

    await ipMonitor.recordApiResult(result);

    if (result.success) {
      youtube.setIpContext({
        ...ipMonitor.getIpContext(),
        lastSuccessfulIp: ipMonitor.getState().currentIp
      });
    }

    return result;
  }

  return Object.freeze({ request });
}
