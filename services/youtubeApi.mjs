import axios from 'axios';
import { setTimeout as sleep } from 'node:timers/promises';
import { classifyApiError } from '../utilities/apiErrors.mjs';
import { createApiAccounting } from '../utilities/apiAccounting.mjs';

const BASE_URL = 'https://www.googleapis.com/youtube/v3';

const ENDPOINTS = Object.freeze({
  'search.list': { resource: 'search', bucket: 'search' },
  'channels.list': { resource: 'channels', bucket: 'general' },
  'playlistItems.list': { resource: 'playlistItems', bucket: 'general' },
  'playlists.list': { resource: 'playlists', bucket: 'general' },
  'videos.list': { resource: 'videos', bucket: 'general' }
});

const DEFAULT_TIMEOUT = 30000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY = 1000;
const MAX_RETRY_DELAY = 60000;

function validateConfiguration(apiKey, client, timeout, maxAttempts, retryDelay, sleepFunction) {
  if (typeof apiKey !== 'string' || apiKey.trim() === '') throw new Error('YouTube API key is required');

  if (typeof client?.get !== 'function') throw new TypeError('Invalid HTTP client');
  if (!Number.isInteger(timeout) || timeout < 1) throw new TypeError('Invalid HTTP timeout');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new TypeError('Invalid maximum attempts');
  if (!Number.isFinite(retryDelay) || retryDelay < 0) throw new TypeError('Invalid retry delay');
  if (typeof sleepFunction !== 'function') throw new TypeError('Invalid sleep function');
}

function successResult(data) {
  return { success: true, skipped: false, data, error: null };
}

function failureResult(error, skipped = false) {
  return { success: false, skipped, data: null, error: structuredClone(error) };
}

function getRetryDelay(baseDelay, attempt, error) {
  const exponentialDelay = Math.min(MAX_RETRY_DELAY, baseDelay * (2 ** (attempt - 1)));
  const headers = error?.response?.headers;
  const retryAfter = headers?.get?.('retry-after') ?? headers?.['retry-after'];

  if (retryAfter === null || retryAfter === undefined || retryAfter === '') return exponentialDelay;

  const seconds = Number(retryAfter);

  const serverDelay = Number.isFinite(seconds)
    ? Math.max(0, seconds * 1000)
    : Math.max(0, Date.parse(retryAfter) - Date.now());

  if (!Number.isFinite(serverDelay)) return exponentialDelay;

  return Math.max(exponentialDelay, serverDelay);
}

function getQuotaBucket(endpointConfig, error) {
  const metric = error?.quotaMetric ?? '';
  const limit = error?.quotaLimit ?? '';

  if (/search_list/i.test(metric) || /searchlist/i.test(limit)) return 'search';
  if (/youtube\.googleapis\.com\/default$/i.test(metric)) return 'general';
  if (/^defaultperdayperproject$/i.test(limit)) return 'general';

  return endpointConfig.bucket;
}

function extractIpContext(context) {
  return {
    currentIp: context?.currentIp ?? null,
    previousIp: context?.previousIp ?? null,
    lastSuccessfulIp: context?.lastSuccessfulIp ?? null
  };
}

export function createYouTubeApi({
  apiKey,
  apiKeyEnv = null,
  client = axios,
  accounting = createApiAccounting(),
  timeout = DEFAULT_TIMEOUT,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryDelay = DEFAULT_RETRY_DELAY,
  sleep: sleepFunction = sleep,
  ipContext = {}
} = {}) {
  validateConfiguration(apiKey, client, timeout, maxAttempts, retryDelay, sleepFunction);

  if (apiKeyEnv !== null && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    throw new TypeError('Invalid API key environment variable name');
  }

  let currentIpContext = extractIpContext(ipContext);
  let globalFailure = null;

  const quotaFailures = new Map();

  function setIpContext(context = {}) {
    currentIpContext = extractIpContext(context);
  }

  function getGlobalFailure() {
    return globalFailure ? structuredClone(globalFailure) : null;
  }

  function getSummary() {
    return accounting.getSummary();
  }

  function classifyError(rawError, context) {
    return { ...classifyApiError(rawError, context), apiKeyEnv };
  }

  function getBlockingError(endpointConfig) {
    if (globalFailure) return globalFailure;

    if (!accounting.isQuotaExhausted(endpointConfig.bucket)) return null;

    const previousFailure = quotaFailures.get(endpointConfig.bucket);

    if (previousFailure) return previousFailure;

    const quota = accounting.getSummary().quotas[endpointConfig.bucket];

    return {
      category: 'DAILY_QUOTA_EXCEEDED',
      message: `Daily ${endpointConfig.bucket} quota exhausted`,
      retryable: false,
      scope: 'quota',
      quotaMetric: quota.quotaMetric,
      quotaLimit: quota.quotaLimit,
      quotaLimitValue: quota.quotaLimitValue,
      quotaUnit: quota.quotaUnit,
      quotaWindowStart: quota.quotaWindowStart,
      apiKeyEnv,
      consumer: quota.consumer
    };
  }

  function registerRestriction(endpointConfig, error) {
    if (error.category === 'DAILY_QUOTA_EXCEEDED') {
      const bucket = getQuotaBucket(endpointConfig, error);

      accounting.markQuotaExhausted(bucket, error);
      quotaFailures.set(bucket, structuredClone(error));

      return;
    }

    if (error.scope === 'global' && !globalFailure) globalFailure = structuredClone(error);
  }

  async function request(endpoint, params = {}, context = {}) {
    if (!Object.hasOwn(ENDPOINTS, endpoint)) throw new Error(`Unsupported endpoint: ${endpoint}`);

    const endpointConfig = ENDPOINTS[endpoint];
    const requestId = accounting.startRequest(endpoint, context);
    const url = `${BASE_URL}/${endpointConfig.resource}`;

    const requestContext = { ...currentIpContext, ...context, endpoint, apiKey };

    const config = {
      params: { ...params, key: apiKey },
      timeout,
      family: 4,
      proxy: false,
      maxRedirects: 0,
      validateStatus: status => status >= 200 && status < 300
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const blockingError = getBlockingError(endpointConfig);

      if (blockingError) {
        if (attempt === 1) {
          accounting.skipRequest(requestId);
          return failureResult(blockingError, true);
        }

        accounting.failRequest(requestId, blockingError);
        return failureResult(blockingError);
      }

      accounting.recordAttempt(requestId);

      let response;

      try {
        response = await client.get(url, config);
      } catch (rawError) {
        const error = classifyError(rawError, requestContext);

        registerRestriction(endpointConfig, error);

        if (!error.retryable || attempt >= maxAttempts) {
          accounting.failRequest(requestId, error);
          return failureResult(error);
        }

        const delay = getRetryDelay(retryDelay, attempt, rawError);

        if (delay > MAX_RETRY_DELAY) {
          accounting.failRequest(requestId, error);
          return failureResult(error);
        }

        try {
          await sleepFunction(delay);
        } catch (sleepError) {
          const error = classifyError(sleepError, requestContext);

          accounting.failRequest(requestId, error);
          return failureResult(error);
        }

        continue;
      }

      accounting.completeRequest(requestId);

      return successResult(response.data);
    }
  }


  async function checkAuthorization(channelId) {
    if (typeof channelId !== 'string' || !channelId.trim()) {
      throw new TypeError('A known channel identifier is required');
    }

    const restriction = globalFailure;

    if (!restriction) return successResult(null);

    if (!['IP_RESTRICTION', 'SUSPECTED_IP_RESTRICTION'].includes(restriction.category)) {
      return failureResult(restriction, true);
    }

    const endpoint = 'channels.list';
    const context = { ...currentIpContext, endpoint, channelId, apiKey };
    const requestId = accounting.startRequest(endpoint, { channelId });

    if (accounting.isQuotaExhausted('general')) {
      accounting.skipRequest(requestId);

      return failureResult({
        category: 'DAILY_QUOTA_EXCEEDED',
        message: 'General API quota exhausted',
        retryable: false,
        scope: 'quota',
        apiKeyEnv
      }, true);
    }

    accounting.recordAttempt(requestId);

    const config = {
      params: { part: 'id', id: channelId, key: apiKey },
      timeout,
      family: 4,
      proxy: false,
      maxRedirects: 0,
      validateStatus: status => status >= 200 && status < 300
    };

    try {
      const response = await client.get(`${BASE_URL}/channels`, config);

      accounting.completeRequest(requestId);

      globalFailure = null;

      return successResult(response.data);
    } catch (rawError) {
      const error = classifyError(rawError, context);

      accounting.failRequest(requestId, error);

      if (error.category === 'DAILY_QUOTA_EXCEEDED') {
        registerRestriction(ENDPOINTS[endpoint], error);
      } else if (['INVALID_API_KEY', 'AUTHENTICATION_FAILED'].includes(error.category)) {
        globalFailure = structuredClone(error);
      }

      return failureResult(error);
    }
  }

  return Object.freeze({ request, getSummary, getGlobalFailure, setIpContext, checkAuthorization, apiKeyEnv });
}
