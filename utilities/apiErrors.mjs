const CLASSIFICATIONS = Object.freeze({
  INVALID_API_KEY: { retryable: false, scope: 'global' },
  INVALID_REQUEST: { retryable: false, scope: 'request' },
  AUTHENTICATION_FAILED: { retryable: false, scope: 'global' },
  IP_RESTRICTION: { retryable: false, scope: 'global' },
  SUSPECTED_IP_RESTRICTION: { retryable: false, scope: 'global' },
  ACCESS_DENIED: { retryable: false, scope: 'global' },
  RESOURCE_FORBIDDEN: { retryable: false, scope: 'resource' },
  DAILY_QUOTA_EXCEEDED: { retryable: false, scope: 'quota' },
  RATE_LIMIT_EXCEEDED: { retryable: true, scope: 'request' },
  RESOURCE_NOT_FOUND: { retryable: false, scope: 'resource' },
  SERVER_ERROR: { retryable: true, scope: 'request' },
  NETWORK_ERROR: { retryable: true, scope: 'request' },
  TIMEOUT: { retryable: true, scope: 'request' },
  REQUEST_CANCELED: { retryable: false, scope: 'request' },
  UNKNOWN_ERROR: { retryable: false, scope: 'request' }
});

const TIMEOUT_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ERR_SOCKET_TIMEOUT']);
const NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
  'ERR_NETWORK'
]);

const RESOURCE_FORBIDDEN_REASONS = new Set([
  'playlistItemsNotAccessible',
  'playlistForbidden',
  'channelForbidden',
  'videoForbidden',
  'privateVideo'
]);

const INVALID_KEY_REASONS = new Set(['API_KEY_INVALID', 'API_KEY_NOT_FOUND', 'keyInvalid']);
const IP_RESTRICTION_REASONS = new Set(['API_KEY_IP_ADDRESS_BLOCKED', 'ipRefererBlocked']);
const DAILY_QUOTA_REASONS = new Set(['quotaExceeded', 'dailyLimitExceeded', 'dailyLimitExceededUnreg']);
const RATE_LIMIT_REASONS = new Set(['RATE_LIMIT_EXCEEDED', 'rateLimitExceeded', 'userRateLimitExceeded']);

const QUOTA_METADATA_FIELDS = Object.freeze([
  'quota_metric',
  'quota_limit',
  'quota_limit_value',
  'quota_unit',
  'window_start_time',
  'consumer'
]);

function extractSensitiveValues(context) {
  const values = [
    context?.apiKey,
    context?.accessToken,
    context?.refreshToken,
    context?.clientSecret
  ];

  return [...new Set(
    values.filter(value =>
      typeof value === 'string' && value.trim().length > 0
    )
  )].sort((a, b) => b.length - a.length);
}

function sanitizeText(value, sensitiveValues = []) {
  if (typeof value !== 'string') {
    return null;
  }

  let sanitized = value
    .replace(
      /([?&](?:key|api_key|access_token|refresh_token|client_secret)=)[^&#\s"'<>]+/gi,
      '$1[REDACTED]'
    )
    .replace(
      /((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi,
      '$1[REDACTED]'
    );

  for (const secret of sensitiveValues) {
    sanitized = sanitized.replaceAll(secret, '[REDACTED]');

    const encodedSecret = encodeURIComponent(secret);

    if (encodedSecret !== secret) {
      sanitized = sanitized.replaceAll(encodedSecret, '[REDACTED]');
    }
  }

  return sanitized;
}

function normalizeNumber(value) {
  if (typeof value !== 'number' && typeof value !== 'string') {
    return null;
  }

  if (typeof value === 'string' && value.trim() === '') {
    return null;
  }

  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

function normalizeHttpStatus(value) {
  if (
    typeof value === 'string' &&
    !/^\d{3}$/.test(value.trim())
  ) {
    return null;
  }

  const status = normalizeNumber(value);

  if (
    status === null ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599
  ) {
    return null;
  }

  return status;
}

function extractGoogleError(error) {
  const googleError = error?.response?.data?.error;

  if (!googleError || typeof googleError !== 'object') {
    return {};
  }

  return googleError;
}

function extractErrorInfoEntries(googleError) {
  const details = Array.isArray(googleError.details) ? googleError.details : [];

  return details.filter(
    detail => detail?.['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo'
  );
}

function extractLegacyErrors(googleError) {
  return Array.isArray(googleError.errors)
    ? googleError.errors.filter(item => item && typeof item === 'object')
    : [];
}

function extractRequestContext(context, sensitiveValues) {
  const currentIp = sanitizeText(context?.currentIp, sensitiveValues);
  const previousIp = sanitizeText(context?.previousIp, sensitiveValues);
  const lastSuccessfulIp = sanitizeText(context?.lastSuccessfulIp, sensitiveValues);

  const ipChanged = currentIp && previousIp ? currentIp !== previousIp : null;

  return {
    endpoint: sanitizeText(context?.endpoint, sensitiveValues),
    channelId: sanitizeText(context?.channelId, sensitiveValues),
    playlistId: sanitizeText(context?.playlistId, sensitiveValues),
    currentIp,
    previousIp,
    lastSuccessfulIp,
    ipChanged
  };
}

function extractQuotaMetadata(metadata, sensitiveValues) {
  return {
    quotaMetric: sanitizeText(metadata?.quota_metric, sensitiveValues),
    quotaLimit: sanitizeText(metadata?.quota_limit, sensitiveValues),
    quotaLimitValue: normalizeNumber(metadata?.quota_limit_value),
    quotaUnit: sanitizeText(metadata?.quota_unit, sensitiveValues),
    quotaWindowStart: sanitizeText(metadata?.window_start_time, sensitiveValues),
    consumer: sanitizeText(metadata?.consumer, sensitiveValues)
  };
}

function identifyQuotaPeriod(quota) {
  const limit = quota.quotaLimit ?? '';
  const unit = quota.quotaUnit ?? '';

  if (/perday|daily/i.test(limit) || /\/(?:d|day)(?:\/|$)/i.test(unit)) return 'daily';

  if (
    /persecond|perminute|perhour/i.test(limit) ||
    /\/(?:s|sec|second|min|minute|h|hr|hour)(?:\/|$)/i.test(unit)
  ) return 'temporary';

  return null;
}

function hasQuotaMetadata(entry) {
  const metadata = entry?.metadata;

  if (!metadata || typeof metadata !== 'object') return false;

  return QUOTA_METADATA_FIELDS.some(field =>
    metadata[field] !== null &&
    metadata[field] !== undefined &&
    metadata[field] !== ''
  );
}

function selectQuotaEntry(entries) {
  const candidates = entries.filter(hasQuotaMetadata);

  const dailyEntry = candidates.find(entry =>
    identifyQuotaPeriod(extractQuotaMetadata(entry.metadata)) === 'daily'
  );

  if (dailyEntry) return dailyEntry;

  const temporaryEntry = candidates.find(entry =>
    identifyQuotaPeriod(extractQuotaMetadata(entry.metadata)) === 'temporary'
  );

  return temporaryEntry ?? candidates[0] ?? {};
}

function hasReason(reasons, candidates) {
  return reasons.some(reason => candidates.has(reason));
}

function hasSuspectedIpRestriction(context) {
  if (!context.currentIp) return false;
  if (context.lastSuccessfulIp) return context.currentIp !== context.lastSuccessfulIp;

  return context.ipChanged === true;
}

function determineCategory({ httpStatus, errorCode, reasons, quota, context }) {
  if (errorCode === 'ERR_CANCELED') return 'REQUEST_CANCELED';
  if (hasReason(reasons, INVALID_KEY_REASONS)) return 'INVALID_API_KEY';
  if (hasReason(reasons, IP_RESTRICTION_REASONS)) return 'IP_RESTRICTION';
  if (httpStatus === 403 || httpStatus === 429) {
    const quotaPeriod = identifyQuotaPeriod(quota);
    if (quotaPeriod === 'daily') return 'DAILY_QUOTA_EXCEEDED';
    if (quotaPeriod === 'temporary') return 'RATE_LIMIT_EXCEEDED';
    if (hasReason(reasons, DAILY_QUOTA_REASONS)) return 'DAILY_QUOTA_EXCEEDED';
    if (hasReason(reasons, RATE_LIMIT_REASONS)) return 'RATE_LIMIT_EXCEEDED';
  }

  if (httpStatus === 400) return 'INVALID_REQUEST';
  if (httpStatus === 401) return 'AUTHENTICATION_FAILED';
  if (httpStatus === 403) {
    if (hasReason(reasons, RESOURCE_FORBIDDEN_REASONS)) return 'RESOURCE_FORBIDDEN';
    if (reasons.includes('ACCESS_DENIED') && hasSuspectedIpRestriction(context)) return 'SUSPECTED_IP_RESTRICTION';

    return 'ACCESS_DENIED';
  }

  if (httpStatus === 404) return 'RESOURCE_NOT_FOUND';
  if (httpStatus === 429) return 'RATE_LIMIT_EXCEEDED';
  if (httpStatus >= 500 && httpStatus <= 599) return 'SERVER_ERROR';
  if (TIMEOUT_CODES.has(errorCode)) return 'TIMEOUT';
  if (NETWORK_CODES.has(errorCode)) return 'NETWORK_ERROR';

  return 'UNKNOWN_ERROR';
}

export function classifyApiError(error, context = {}) {
  const sensitiveValues = extractSensitiveValues(context);
  const googleError = extractGoogleError(error);
  const errorInfoEntries = extractErrorInfoEntries(googleError);
  const legacyErrors = extractLegacyErrors(googleError);
  const httpStatus = normalizeHttpStatus(error?.response?.status ?? googleError.code);

  const reasons = [...new Set([
    ...errorInfoEntries.map(item => item.reason),
    ...legacyErrors.map(item => item.reason)
  ].filter(reason => typeof reason === 'string'))];

  const requestContext = extractRequestContext(context, sensitiveValues);

  const quotaEntry = selectQuotaEntry(errorInfoEntries);
  const quota = extractQuotaMetadata(quotaEntry.metadata, sensitiveValues);

  const category = determineCategory({
    httpStatus,
    errorCode: error?.code,
    reasons,
    quota,
    context: requestContext
  });

  const classification = CLASSIFICATIONS[category];

  return {
    category,
    httpStatus,
    googleStatus: sanitizeText(googleError.status, sensitiveValues),
    googleReason: sanitizeText(reasons[0], sensitiveValues),
    message: sanitizeText(
      googleError.message ??
      error?.message ??
      (typeof error === 'string' ? error : null),
      sensitiveValues
    ) ?? 'Unknown API error',
    retryable: classification.retryable,
    scope: classification.scope,
    ...requestContext,
    ...quota
  };
}
