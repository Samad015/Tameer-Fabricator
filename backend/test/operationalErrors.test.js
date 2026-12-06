const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const app = require('../src/app');
const User = require('../src/models/User');

test('a database failure gets a correlation ID without disclosing the original error', async t => {
  const syntheticPrivateData = 'synthetic-customer-data-that-must-not-appear';
  const failure = new Error(syntheticPrivateData);
  failure.name = 'MongoServerError';
  t.mock.method(User, 'find', () => { throw failure; });
  const log = t.mock.method(console, 'error', () => {});
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/dealers/search`);
  assert.equal(response.status, 500);
  const requestId = response.headers.get('x-request-id');
  assert.match(requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(await response.json(), { success: false, message: 'Server error while searching dealers.' });
  assert.deepEqual(log.mock.calls[0].arguments, [{ event: 'dealer.search_failed', requestId, failureClass: 'MongoServerError' }]);
});
