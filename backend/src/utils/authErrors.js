const { requestIdFor, logFailure, reportRequestFailure } = require('./operationalErrors');

module.exports = {
  authRequestId: requestIdFor,
  logAuthError: (requestId, event, error) => logFailure(event, error, requestId),
  reportAuthError: reportRequestFailure
};
