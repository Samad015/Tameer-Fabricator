const { randomUUID } = require('node:crypto');

const KNOWN_FAILURES = new Set([
  'MongoServerError', 'MongoNetworkError', 'MongooseServerSelectionError',
  'ValidationError', 'CastError', 'TypeError', 'TimeoutError', 'AbortError'
]);

function requestIdFor(res) {
  const requestId = res.locals.requestId ||= randomUUID();
  res.set('X-Request-Id', requestId);
  return requestId;
}

function logFailure(event, error, requestId = randomUUID()) {
  const failureClass = KNOWN_FAILURES.has(error?.name) ? error.name : 'Error';
  console.error({ event, requestId, failureClass });
}

function reportRequestFailure(res, event, error) {
  logFailure(event, error, requestIdFor(res));
}

module.exports = { requestIdFor, logFailure, reportRequestFailure };
