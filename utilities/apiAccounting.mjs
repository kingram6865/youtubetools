
const DEFAULT_ENDPOINT_COSTS = Object.freeze({
  'search.list': Object.freeze({ bucket: 'search', cost: 1 }),
  'channels.list': Object.freeze({ bucket: 'general', cost: 1 }),
  'playlistItems.list': Object.freeze({ bucket: 'general', cost: 1 }),
  'playlists.list': Object.freeze({ bucket: 'general', cost: 1 }),
  'videos.list': Object.freeze({ bucket: 'general', cost: 1 })
});

function createCounters() {
  return { requests: 0, attempts: 0, successes: 0, failures: 0, retries: 0, skipped: 0, pending: 0 };
}

function createQuotaCounters() {
  return {
    estimatedConsumed: 0,
    exhausted: false,
    quotaMetric: null,
    quotaLimit: null,
    quotaLimitValue: null,
    quotaUnit: null,
    quotaWindowStart: null,
    consumer: null
  };
}

function getOrCreateCounters(collection, key) {
  if (!collection.has(key)) collection.set(key, createCounters());
  return collection.get(key);
}

function getChannelIds(context) {
  const channelIds = Array.isArray(context?.channelIds) ? context.channelIds : [];
  const values = [context?.channelId, ...channelIds];

  return [...new Set(values.filter(value => typeof value === 'string' && value.trim() !== ''))];
}

function createEndpointCosts(overrides) {
  const costs = new Map();

  for (const [endpoint, config] of Object.entries({ ...DEFAULT_ENDPOINT_COSTS, ...overrides })) {
    if (typeof config?.bucket !== 'string' || config.bucket.trim() === '') {
      throw new TypeError(`Invalid quota bucket for endpoint: ${endpoint}`);
    }

    if (!Number.isInteger(config.cost) || config.cost < 1) {
      throw new TypeError(`Invalid quota cost for endpoint: ${endpoint}`);
    }

    costs.set(endpoint, { bucket: config.bucket, cost: config.cost });
  }

  return costs;
}

function createQuotaBuckets(endpointCosts) {
  const buckets = new Map([
    ['search', createQuotaCounters()],
    ['general', createQuotaCounters()]
  ]);

  for (const { bucket } of endpointCosts.values()) {
    if (!buckets.has(bucket)) buckets.set(bucket, createQuotaCounters());
  }

  return buckets;
}

function getQuotaMetadata(error) {
  return {
    quotaMetric: error?.quotaMetric ?? null,
    quotaLimit: error?.quotaLimit ?? null,
    quotaLimitValue: error?.quotaLimitValue ?? null,
    quotaUnit: error?.quotaUnit ?? null,
    quotaWindowStart: error?.quotaWindowStart ?? null,
    consumer: error?.consumer ?? null
  };
}

export function createApiAccounting({ endpointCosts = {}, clock = Date.now } = {}) {
  const costs = createEndpointCosts(endpointCosts);
  const quotas = createQuotaBuckets(costs);

  const totals = createCounters();
  const endpoints = new Map();
  const channels = new Map();
  const errors = new Map();
  const requests = new Map();

  const startedAt = clock();
  let sequence = 0;

  function getRequest(requestId) {
    const request = requests.get(requestId);

    if (!request) throw new Error(`Unknown request identifier: ${requestId}`);
    if (request.status !== 'pending') throw new Error(`Request already finalized: ${requestId}`);

    return request;
  }

  function getQuota(bucket) {
    const quota = quotas.get(bucket);

    if (!quota) throw new Error(`Unknown quota bucket: ${bucket}`);

    return quota;
  }

  function updateCounters(request, field, amount = 1) {
    totals[field] += amount;

    getOrCreateCounters(endpoints, request.endpoint)[field] += amount;

    for (const channelId of request.channelIds) {
      getOrCreateCounters(channels, channelId)[field] += amount;
    }
  }

  function startRequest(endpoint, context = {}) {
    const config = costs.get(endpoint);

    if (!config) throw new Error(`Unknown API endpoint: ${endpoint}`);

    const requestId = ++sequence;

    const request = {
      endpoint,
      channelIds: getChannelIds(context),
      bucket: config.bucket,
      cost: config.cost,
      attempts: 0,
      status: 'pending'
    };

    requests.set(requestId, request);

    updateCounters(request, 'requests');
    updateCounters(request, 'pending');

    return requestId;
  }

  function recordAttempt(requestId) {
    const request = getRequest(requestId);

    if (request.attempts > 0) updateCounters(request, 'retries');

    request.attempts++;

    updateCounters(request, 'attempts');

    getQuota(request.bucket).estimatedConsumed += request.cost;
  }

  function finalizeRequest(request, status, counter) {
    request.status = status;

    updateCounters(request, counter);
    updateCounters(request, 'pending', -1);
  }

  function completeRequest(requestId) {
    const request = getRequest(requestId);

    if (request.attempts === 0) throw new Error(`Request has no recorded attempts: ${requestId}`);

    finalizeRequest(request, 'success', 'successes');
  }

  function failRequest(requestId, error) {
    const request = getRequest(requestId);
    const category = typeof error?.category === 'string' ? error.category : 'UNKNOWN_ERROR';

    errors.set(category, (errors.get(category) ?? 0) + 1);

    finalizeRequest(request, 'failed', 'failures');
  }

  function skipRequest(requestId) {
    const request = getRequest(requestId);

    if (request.attempts > 0) throw new Error(`Cannot skip an attempted request: ${requestId}`);

    finalizeRequest(request, 'skipped', 'skipped');
  }

  function markQuotaExhausted(bucket, error = {}) {
    const quota = getQuota(bucket);

    Object.assign(quota, getQuotaMetadata(error), { exhausted: true });
  }

  function isQuotaExhausted(bucket) {
    return getQuota(bucket).exhausted;
  }

  function getSummary() {
    return structuredClone({
      startedAt: new Date(startedAt).toISOString(),
      durationMs: Math.max(0, clock() - startedAt),
      totals,
      endpoints: Object.fromEntries(endpoints),
      channels: Object.fromEntries(channels),
      quotas: Object.fromEntries(quotas),
      errors: Object.fromEntries(errors)
    });
  }

  return Object.freeze({
    startRequest,
    recordAttempt,
    completeRequest,
    failRequest,
    skipRequest,
    markQuotaExhausted,
    isQuotaExhausted,
    getSummary
  });
}
