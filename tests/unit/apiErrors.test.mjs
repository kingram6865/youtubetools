
import test from 'node:test';
import assert from 'node:assert/strict';

import { classifyApiError } from '../../utilities/apiErrors.mjs';

const IP_CONTEXT = Object.freeze({
  endpoint: 'playlistItems.list',
  currentIp: '203.0.113.25',
  previousIp: '203.0.113.10',
  lastSuccessfulIp: '203.0.113.10'
});

function createApiError(httpStatus, {
  message = 'API request failed',
  googleStatus = null,
  reason = null,
  metadata = {},
  errors = []
} = {}) {
  return {
    message,
    response: {
      status: httpStatus,
      data: {
        error: {
          code: httpStatus,
          message,
          status: googleStatus,
          errors,
          details: reason ? [
            {
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason,
              domain: 'googleapis.com',
              metadata
            }
          ] : []
        }
      }
    }
  };
}

function assertClassification(result, expected) {
  for (const [key, value] of Object.entries(expected)) {
    assert.deepEqual(result[key], value, `Unexpected value for ${key}`);
  }
}

// 01 — Invalid API key

test('classifies an invalid API key', () => {
  const error = createApiError(400, {
    googleStatus: 'INVALID_ARGUMENT',
    reason: 'API_KEY_INVALID'
  });

  assertClassification(classifyApiError(error), {
    category: 'INVALID_API_KEY',
    httpStatus: 400,
    googleReason: 'API_KEY_INVALID',
    retryable: false,
    scope: 'global'
  });
});

// 02 — Invalid request

test('classifies an invalid API request', () => {
  const error = createApiError(400, {
    googleStatus: 'INVALID_ARGUMENT'
  });

  assertClassification(classifyApiError(error), {
    category: 'INVALID_REQUEST',
    httpStatus: 400,
    retryable: false,
    scope: 'request'
  });
});

// 03 — Authentication failure

test('classifies an authentication failure', () => {
  const error = createApiError(401, {
    googleStatus: 'UNAUTHENTICATED'
  });

  assertClassification(classifyApiError(error), {
    category: 'AUTHENTICATION_FAILED',
    httpStatus: 401,
    retryable: false,
    scope: 'global'
  });
});

// 04 — Explicit IP restriction

test('classifies an explicit API key IP restriction', () => {
  const error = createApiError(403, {
    googleStatus: 'PERMISSION_DENIED',
    reason: 'API_KEY_IP_ADDRESS_BLOCKED'
  });

  assertClassification(classifyApiError(error, IP_CONTEXT), {
    category: 'IP_RESTRICTION',
    httpStatus: 403,
    retryable: false,
    scope: 'global',
    ipChanged: true
  });
});

// 05 — Suspected IP restriction after an IP change

test('suspects an IP restriction when access is denied after an IP change', () => {
  const error = createApiError(403, {
    googleStatus: 'PERMISSION_DENIED',
    reason: 'ACCESS_DENIED'
  });

  assertClassification(classifyApiError(error, IP_CONTEXT), {
    category: 'SUSPECTED_IP_RESTRICTION',
    retryable: false,
    scope: 'global',
    ipChanged: true
  });
});

// 06 — Persistent suspected IP restriction

test('recognizes a persistent suspected IP restriction on a subsequent run', () => {
  const error = createApiError(403, {
    googleStatus: 'PERMISSION_DENIED',
    reason: 'ACCESS_DENIED'
  });

  const context = {
    currentIp: '203.0.113.25',
    previousIp: '203.0.113.25',
    lastSuccessfulIp: '203.0.113.10'
  };

  assertClassification(classifyApiError(error, context), {
    category: 'SUSPECTED_IP_RESTRICTION',
    retryable: false,
    scope: 'global',
    ipChanged: false
  });
});

// 07 — Access denied without an IP change

test('classifies access denied when the IP address has not changed', () => {
  const error = createApiError(403, {
    googleStatus: 'PERMISSION_DENIED',
    reason: 'ACCESS_DENIED'
  });

  const context = {
    currentIp: '203.0.113.10',
    previousIp: '203.0.113.10',
    lastSuccessfulIp: '203.0.113.10'
  };

  assertClassification(classifyApiError(error, context), {
    category: 'ACCESS_DENIED',
    retryable: false,
    scope: 'global',
    ipChanged: false
  });
});

// 08 — Access denied without IP information

test('does not assume an IP restriction without IP information', () => {
  const error = createApiError(403, {
    googleStatus: 'PERMISSION_DENIED',
    reason: 'ACCESS_DENIED'
  });

  assertClassification(classifyApiError(error), {
    category: 'ACCESS_DENIED',
    retryable: false,
    scope: 'global',
    ipChanged: null
  });
});

// 09 — Resource-specific permission failure

test('classifies an inaccessible playlist as a resource-specific failure', () => {
  const error = createApiError(403, {
    googleStatus: 'PERMISSION_DENIED',
    errors: [
      {
        domain: 'youtube.playlistItem',
        reason: 'playlistItemsNotAccessible',
        message: 'Playlist items are not accessible'
      }
    ]
  });

  assertClassification(classifyApiError(error, IP_CONTEXT), {
    category: 'RESOURCE_FORBIDDEN',
    googleReason: 'playlistItemsNotAccessible',
    retryable: false,
    scope: 'resource'
  });
});

// 10 — Legacy daily quota response

test('classifies a legacy quotaExceeded response', () => {
  const error = createApiError(403, {
    errors: [
      {
        domain: 'youtube.quota',
        reason: 'quotaExceeded',
        message: 'The request cannot be completed because quota was exceeded'
      }
    ]
  });

  assertClassification(classifyApiError(error), {
    category: 'DAILY_QUOTA_EXCEEDED',
    httpStatus: 403,
    googleReason: 'quotaExceeded',
    retryable: false,
    scope: 'quota'
  });
});

// 11 — Daily search quota exhaustion

test('extracts daily search quota information from a Google API response', () => {
  const error = createApiError(429, {
    googleStatus: 'RESOURCE_EXHAUSTED',
    reason: 'RATE_LIMIT_EXCEEDED',
    metadata: {
      service: 'youtube.googleapis.com',
      quota_metric: 'youtube.googleapis.com/search_list',
      quota_limit: 'defaultSearchListPerDayPerProject',
      quota_limit_value: '100',
      quota_unit: '1/d/{project}',
      consumer: 'projects/123456789',
      window_start_time: '1797494400'
    }
  });

  assertClassification(classifyApiError(error, {
    endpoint: 'search.list'
  }), {
    category: 'DAILY_QUOTA_EXCEEDED',
    httpStatus: 429,
    googleStatus: 'RESOURCE_EXHAUSTED',
    googleReason: 'RATE_LIMIT_EXCEEDED',
    retryable: false,
    scope: 'quota',
    endpoint: 'search.list',
    quotaMetric: 'youtube.googleapis.com/search_list',
    quotaLimit: 'defaultSearchListPerDayPerProject',
    quotaLimitValue: 100,
    quotaUnit: '1/d/{project}',
    quotaWindowStart: '1797494400',
    consumer: 'projects/123456789'
  });
});

// 12 — Temporary rate limit

test('distinguishes a temporary rate limit from daily quota exhaustion', () => {
  const error = createApiError(429, {
    googleStatus: 'RESOURCE_EXHAUSTED',
    reason: 'RATE_LIMIT_EXCEEDED',
    metadata: {
      quota_metric: 'youtube.googleapis.com/requests',
      quota_limit: 'RequestsPerMinutePerProject',
      quota_limit_value: '60',
      quota_unit: '1/min/{project}'
    }
  });

  assertClassification(classifyApiError(error), {
    category: 'RATE_LIMIT_EXCEEDED',
    httpStatus: 429,
    retryable: true,
    scope: 'request',
    quotaLimitValue: 60
  });
});

// 13 — Resource not found

test('classifies a missing resource', () => {
  const error = createApiError(404, {
    googleStatus: 'NOT_FOUND'
  });

  assertClassification(classifyApiError(error), {
    category: 'RESOURCE_NOT_FOUND',
    httpStatus: 404,
    retryable: false,
    scope: 'resource'
  });
});

// 14–17 — Server errors

for (const status of [500, 502, 503, 504]) {
  test(`classifies HTTP ${status} as a retryable server error`, () => {
    const error = createApiError(status);

    assertClassification(classifyApiError(error), {
      category: 'SERVER_ERROR',
      httpStatus: status,
      retryable: true,
      scope: 'request'
    });
  });
}

// 18 — Connection reset

test('classifies a connection reset as a network error', () => {
  const error = {
    code: 'ECONNRESET',
    message: 'Connection reset by peer'
  };

  assertClassification(classifyApiError(error), {
    category: 'NETWORK_ERROR',
    httpStatus: null,
    retryable: true,
    scope: 'request'
  });
});

// 19 — Temporary DNS failure

test('classifies a temporary DNS failure as a network error', () => {
  const error = {
    code: 'EAI_AGAIN',
    message: 'Temporary DNS resolution failure'
  };

  assertClassification(classifyApiError(error), {
    category: 'NETWORK_ERROR',
    httpStatus: null,
    retryable: true,
    scope: 'request'
  });
});

// 20 — Request timeout

test('classifies an Axios request timeout', () => {
  const error = {
    code: 'ECONNABORTED',
    message: 'timeout of 10000ms exceeded'
  };

  assertClassification(classifyApiError(error), {
    category: 'TIMEOUT',
    httpStatus: null,
    retryable: true,
    scope: 'request'
  });
});

// 21 — Unknown error

test('classifies an unrecognized JavaScript error', () => {
  const error = new Error('Unexpected application failure');

  assertClassification(classifyApiError(error), {
    category: 'UNKNOWN_ERROR',
    httpStatus: null,
    message: 'Unexpected application failure',
    retryable: false,
    scope: 'request'
  });
});

// 22 — Empty error object

test('handles an empty error object', () => {
  assertClassification(classifyApiError({}), {
    category: 'UNKNOWN_ERROR',
    httpStatus: null,
    retryable: false,
    scope: 'request'
  });
});

// 23 — Null error

test('handles a null error without throwing', () => {
  assertClassification(classifyApiError(null), {
    category: 'UNKNOWN_ERROR',
    httpStatus: null,
    retryable: false,
    scope: 'request'
  });
});

// 24 — Request context preservation

test('preserves request and IP context', () => {
  const error = createApiError(503);

  const context = {
    ...IP_CONTEXT,
    channelId: 'UC_TEST_CHANNEL',
    playlistId: 'UU_TEST_PLAYLIST'
  };

  assertClassification(classifyApiError(error, context), {
    endpoint: 'playlistItems.list',
    channelId: 'UC_TEST_CHANNEL',
    playlistId: 'UU_TEST_PLAYLIST',
    currentIp: '203.0.113.25',
    previousIp: '203.0.113.10',
    lastSuccessfulIp: '203.0.113.10',
    ipChanged: true
  });
});

// 25 — API key redaction

test('redacts API keys appearing in error messages', () => {
  const secret = 'TEST_API_KEY_SECRET';

  const error = createApiError(403, {
    message: `Request failed: https://www.googleapis.com/youtube/v3/videos?key=${secret}`
  });

  const result = classifyApiError(error);

  assert.equal(JSON.stringify(result).includes(secret), false);
});

// 26 — Authorization header protection

test('does not expose authorization credentials from Axios configuration', () => {
  const secret = 'TEST_AUTHORIZATION_SECRET';
  const error = createApiError(401);

  error.config = {
    headers: {
      Authorization: `Bearer ${secret}`
    }
  };

  const result = classifyApiError(error);

  assert.equal(JSON.stringify(result).includes(secret), false);
});

// 27 — Raw Axios configuration protection

test('does not include raw Axios configuration or request objects', () => {
  const error = createApiError(500);

  error.config = {
    url: 'https://www.googleapis.com/youtube/v3/videos',
    params: {
      key: 'TEST_API_KEY_SECRET'
    }
  };

  error.request = {
    internalData: 'TEST_INTERNAL_REQUEST_DATA'
  };

  const result = classifyApiError(error);
  const serialized = JSON.stringify(result);

  assert.equal(Object.hasOwn(result, 'config'), false);
  assert.equal(Object.hasOwn(result, 'request'), false);
  assert.equal(serialized.includes('TEST_API_KEY_SECRET'), false);
  assert.equal(serialized.includes('TEST_INTERNAL_REQUEST_DATA'), false);
});


// 28 — Known API key in a non-URL message

test('redacts a known API key appearing outside a URL', () => {
  const secret = 'TEST_API_KEY_SECRET';

  const error = createApiError(403, {
    message: `The API key ${secret} was rejected`
  });

  const result = classifyApiError(error, {
    apiKey: secret
  });

  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(result.message, 'The API key [REDACTED] was rejected');
});

// 29 — Multiple sensitive URL parameters

test('redacts multiple sensitive query parameters', () => {
  const secrets = [
    'TEST_API_KEY_SECRET',
    'TEST_ACCESS_TOKEN_SECRET',
    'TEST_REFRESH_TOKEN_SECRET',
    'TEST_CLIENT_SECRET'
  ];

  const url = [
    'https://www.googleapis.com/youtube/v3/videos',
    `?key=${secrets[0]}`,
    `&access_token=${secrets[1]}`,
    `&refresh_token=${secrets[2]}`,
    `&client_secret=${secrets[3]}`
  ].join('');

  const error = createApiError(403, {
    message: `Request failed: ${url}`
  });

  const result = classifyApiError(error);
  const serialized = JSON.stringify(result);

  for (const secret of secrets) {
    assert.equal(serialized.includes(secret), false);
  }

  assert.equal(
    (result.message.match(/\[REDACTED\]/g) ?? []).length,
    4
  );
});

// 30 — Bearer token in an error message

test('redacts a Bearer token embedded in an error message', () => {
  const secret = 'TEST_BEARER_TOKEN_SECRET';

  const error = createApiError(401, {
    message: `Authorization: Bearer ${secret}`
  });

  const result = classifyApiError(error);

  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(result.message, 'Authorization: Bearer [REDACTED]');
});

// 31 — Basic authorization in an error message

test('redacts Basic authorization embedded in an error message', () => {
  const secret = Buffer.from('testuser:testpassword').toString('base64');

  const error = createApiError(401, {
    message: `Authorization: Basic ${secret}`
  });

  const result = classifyApiError(error);

  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(result.message, 'Authorization: Basic [REDACTED]');
});

// 32 — Malformed Google error details

test('handles malformed Google error details without throwing', () => {
  const error = createApiError(403);

  error.response.data.error.details = [
    null,
    undefined,
    123,
    'invalid detail',
    {},
    {
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'ACCESS_DENIED',
      metadata: null
    }
  ];

  assertClassification(classifyApiError(error), {
    category: 'ACCESS_DENIED',
    httpStatus: 403,
    googleReason: 'ACCESS_DENIED',
    quotaMetric: null,
    quotaLimit: null,
    quotaLimitValue: null
  });
});

// 33 — Malformed legacy error array

test('handles malformed legacy Google errors without throwing', () => {
  const error = createApiError(403);

  error.response.data.error.errors = [
    null,
    undefined,
    123,
    'invalid error',
    {},
    {
      reason: 'playlistItemsNotAccessible'
    }
  ];

  assertClassification(classifyApiError(error), {
    category: 'RESOURCE_FORBIDDEN',
    googleReason: 'playlistItemsNotAccessible',
    retryable: false,
    scope: 'resource'
  });
});

// 34 — Null request context

test('handles a null request context without throwing', () => {
  const error = createApiError(503);

  assertClassification(classifyApiError(error, null), {
    category: 'SERVER_ERROR',
    endpoint: null,
    channelId: null,
    playlistId: null,
    currentIp: null,
    previousIp: null,
    lastSuccessfulIp: null,
    ipChanged: null
  });
});

// 35 — Invalid HTTP status values

test('normalizes invalid HTTP status values to null', () => {
  const invalidStatuses = [
    'invalid',
    NaN,
    Infinity,
    -Infinity,
    '',
    true,
    false,
    [],
    {},
    403.5
  ];

  for (const status of invalidStatuses) {
    const error = createApiError(status);

    assertClassification(classifyApiError(error), {
      category: 'UNKNOWN_ERROR',
      httpStatus: null,
      retryable: false
    });
  }
});

// 36 — HTTP status outside the valid range

test('rejects HTTP status values outside the valid range', () => {
  const invalidStatuses = [
    -1,
    0,
    99,
    600,
    999
  ];

  for (const status of invalidStatuses) {
    const error = createApiError(status);

    assertClassification(classifyApiError(error), {
      category: 'UNKNOWN_ERROR',
      httpStatus: null
    });
  }
});

// 37 — Explicit temporary quota metadata takes precedence

test('prioritizes temporary quota metadata over a legacy quotaExceeded reason', () => {
  const error = createApiError(429, {
    googleStatus: 'RESOURCE_EXHAUSTED',
    reason: 'RATE_LIMIT_EXCEEDED',
    metadata: {
      quota_metric: 'youtube.googleapis.com/requests',
      quota_limit: 'RequestsPerMinutePerProject',
      quota_limit_value: '60',
      quota_unit: '1/min/{project}'
    },
    errors: [
      {
        reason: 'quotaExceeded'
      }
    ]
  });

  assertClassification(classifyApiError(error), {
    category: 'RATE_LIMIT_EXCEEDED',
    httpStatus: 429,
    retryable: true,
    scope: 'request',
    quotaLimitValue: 60
  });
});

// 38 — Daily quota without quota_unit

test('identifies daily quota exhaustion without quota_unit metadata', () => {
  const error = createApiError(429, {
    googleStatus: 'RESOURCE_EXHAUSTED',
    reason: 'RATE_LIMIT_EXCEEDED',
    metadata: {
      quota_metric: 'youtube.googleapis.com/search_list',
      quota_limit: 'defaultSearchListPerDayPerProject',
      quota_limit_value: '100',
      window_start_time: '1797494400'
    }
  });

  assertClassification(classifyApiError(error), {
    category: 'DAILY_QUOTA_EXCEEDED',
    httpStatus: 429,
    retryable: false,
    scope: 'quota',
    quotaLimitValue: 100,
    quotaUnit: null,
    quotaWindowStart: '1797494400'
  });
});

// 39 — HTTP 429 without Google metadata

test('classifies an unqualified HTTP 429 as a retryable rate limit', () => {
  const error = createApiError(429);

  assertClassification(classifyApiError(error), {
    category: 'RATE_LIMIT_EXCEEDED',
    httpStatus: 429,
    retryable: true,
    scope: 'request',
    quotaMetric: null,
    quotaLimit: null
  });
});

// 40 — Explicit request cancellation

test('classifies an intentionally canceled Axios request', () => {
  const error = {
    code: 'ERR_CANCELED',
    message: 'Request canceled'
  };

  assertClassification(classifyApiError(error), {
    category: 'REQUEST_CANCELED',
    httpStatus: null,
    retryable: false,
    scope: 'request',
    message: 'Request canceled'
  });
});

// 41 — Multiple Google ErrorInfo entries

test('extracts quota information from multiple Google ErrorInfo entries', () => {
  const error = createApiError(429, {
    googleStatus: 'RESOURCE_EXHAUSTED'
  });

  error.response.data.error.details = [
    {
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'RATE_LIMIT_EXCEEDED',
      domain: 'googleapis.com',
      metadata: {
        service: 'youtube.googleapis.com'
      }
    },
    {
      '@type': 'type.googleapis.com/google.rpc.LocalizedMessage',
      locale: 'en-US',
      message: 'Daily search quota exceeded'
    },
    {
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'RATE_LIMIT_EXCEEDED',
      domain: 'googleapis.com',
      metadata: {
        quota_metric: 'youtube.googleapis.com/search_list',
        quota_limit: 'defaultSearchListPerDayPerProject',
        quota_limit_value: '100',
        quota_unit: '1/d/{project}',
        window_start_time: '1797494400'
      }
    }
  ];

  assertClassification(classifyApiError(error), {
    category: 'DAILY_QUOTA_EXCEEDED',
    httpStatus: 429,
    retryable: false,
    scope: 'quota',
    quotaMetric: 'youtube.googleapis.com/search_list',
    quotaLimit: 'defaultSearchListPerDayPerProject',
    quotaLimitValue: 100,
    quotaUnit: '1/d/{project}',
    quotaWindowStart: '1797494400'
  });
});

// 42 — Return to a previously successful IP address

test('does not suspect an IP restriction after returning to a successful IP', () => {
  const error = createApiError(403, {
    googleStatus: 'PERMISSION_DENIED',
    reason: 'ACCESS_DENIED'
  });

  const context = {
    currentIp: '203.0.113.10',
    previousIp: '203.0.113.25',
    lastSuccessfulIp: '203.0.113.10'
  };

  assertClassification(classifyApiError(error, context), {
    category: 'ACCESS_DENIED',
    httpStatus: 403,
    retryable: false,
    scope: 'global',
    ipChanged: true,
    currentIp: '203.0.113.10',
    previousIp: '203.0.113.25',
    lastSuccessfulIp: '203.0.113.10'
  });
});
