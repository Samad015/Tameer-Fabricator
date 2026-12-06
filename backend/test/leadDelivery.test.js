const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { ObjectId } = require('mongoose').Types;
const app = require('../src/app');
const Lead = require('../src/models/Lead');
const User = require('../src/models/User');
const { processNext } = require('../src/services/leadDelivery');

let server;
let origin;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise(resolve => server.close(resolve)));

function submit(fields = {}) {
  return fetch(`${origin}/api/contact`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Synthetic Lead', phone: '9876543210', ...fields })
  });
}

function configureInbox(t, address) {
  const old = process.env.LEAD_INBOX_EMAIL;
  process.env.LEAD_INBOX_EMAIL = address;
  t.after(() => {
    if (old === undefined) delete process.env.LEAD_INBOX_EMAIL;
    else process.env.LEAD_INBOX_EMAIL = old;
  });
}

test('one general quote persists a single notification and only coarse customer location', async t => {
  configureInbox(t, 'site@example.test');
  const records = [];
  t.mock.method(Lead.prototype, 'save', async function () {
    records.push(this.toObject());
    return this;
  });
  const response = await submit({
    location: {
      city: 'Bareilly', state: 'Uttar Pradesh', pincode: '243001',
      latitude: 28.367, longitude: 79.431, accuracy: 11, source: 'gps', capturedAt: '2026-01-01'
    }
  });
  assert.equal(response.status, 200);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].location, { city: 'Bareilly', state: 'Uttar Pradesh', pincode: '243001' });
  assert.equal(records[0].requestId, response.headers.get('x-request-id'));
  assert.deepEqual(Object.keys(records[0].notifications), ['site']);
  assert.equal(records[0].notifications.site.status, 'pending');
});

test('workshop quotes queue separate channels only when recipients differ', async t => {
  configureInbox(t, 'site@example.test');
  const dealerId = new ObjectId();
  const dealer = { _id: dealerId, email: 'workshop@example.test' };
  t.mock.method(User, 'findOne', async () => dealer);
  const records = [];
  t.mock.method(Lead.prototype, 'save', async function () { records.push(this.toObject()); return this; });

  assert.equal((await submit({ dealerId })).status, 200);
  assert.deepEqual(Object.keys(records[0].notifications).sort(), ['site', 'workshop']);
  assert.equal(String(records[0].dealer), String(dealerId));

  dealer.email = 'SITE@example.test';
  assert.equal((await submit({ dealerId, location: { latitude: 28.367, longitude: 79.431 } })).status, 200);
  assert.deepEqual(Object.keys(records[1].notifications), ['workshop']);
  assert.equal(records[1].location, undefined);
});

test('lead logs and retrievable JSON omit private persistence details', async t => {
  const message = 'A raw error containing a customer identifier and credential';
  t.mock.method(Lead.prototype, 'save', async () => { throw new Error(message); });
  const log = t.mock.method(console, 'error', () => {});
  const response = await submit();
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { success: false, message: 'Failed to submit quote request.' });
  const [[diagnostic]] = log.mock.calls.map(call => call.arguments);
  assert.deepEqual(diagnostic, {
    event: 'lead_persistence_failed', requestId: response.headers.get('x-request-id'), failureClass: 'Error'
  });
  assert.equal(JSON.stringify(diagnostic).includes(message), false);

  const historical = Lead.hydrate({
    location: { city: 'Bareilly', latitude: 28.367, longitude: 79.431 },
    requestId: 'internal-correlation-id', notifications: { site: { status: 'pending' } }
  }).toJSON();
  assert.deepEqual(historical.location, { city: 'Bareilly' });
  assert.equal('requestId' in historical, false);
  assert.equal('notifications' in historical, false);
});

test('delivery failure reschedules only the claimed job and retry marks it delivered', async t => {
  configureInbox(t, 'site@example.test');
  const lead = {
    _id: new ObjectId(), name: 'Synthetic Lead', phone: '9876543210', message: '<requirements>',
    requestId: 'synthetic-request-id', notifications: { site: { attempts: 0 } }
  };
  const job = lead.notifications.site;
  t.mock.method(Lead, 'findOneAndUpdate', (filter, update) => ({
    select() { return this; },
    async lean() {
      assert.deepEqual(filter['notifications.site.status'].$in, ['pending', 'delivering']);
      job.attempts += update.$inc['notifications.site.attempts'];
      job.claimId = update.$set['notifications.site.claimId'];
      return lead;
    }
  }));
  const writes = t.mock.method(Lead, 'updateOne', async (filter) => {
    assert.equal(filter._id, lead._id);
    assert.equal(filter['notifications.site.claimId'], job.claimId);
    return { modifiedCount: 1 };
  });
  const log = t.mock.method(console, 'error', () => {});
  await processNext('site', async () => { throw new Error('private provider error'); });
  const retry = writes.mock.calls[0].arguments[1];
  assert.equal(retry.$set['notifications.site.status'], 'pending');
  assert.equal(retry.$set['notifications.site.lastFailure'], 'provider_failed');
  assert.ok(retry.$set['notifications.site.availableAt'] > new Date());
  assert.equal(log.mock.calls[0].arguments[0].requestId, lead.requestId);
  assert.equal(JSON.stringify(log.mock.calls[0].arguments).includes('private provider error'), false);

  await processNext('site', async notice => {
    assert.equal(notice.toEmail, 'site@example.test');
    assert.match(notice.htmlContent, /&lt;requirements&gt;/);
    return true;
  });
  const delivered = writes.mock.calls[1].arguments[1];
  assert.equal(delivered.$set['notifications.site.status'], 'delivered');
  assert.ok(delivered.$set['notifications.site.deliveredAt'] instanceof Date);
  assert.equal(delivered.$unset['notifications.site.availableAt'], 1);
});
