const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');
const User = require('../src/models/User');

const env = {
  JWT_SECRET: 'membership-test-session-secret-0123456789',
  RAZORPAY_MODE: 'test',
  RAZORPAY_KEY_ID: 'rzp_test_membership',
  RAZORPAY_KEY_SECRET: 'membership-provider-test-secret',
  RAZORPAY_WEBHOOK_SECRET: 'membership-webhook-test-secret',
  RAZORPAY_RETURN_ORIGIN: 'https://example.com'
};
const previousEnv = {};
const requestApp = global.fetch;
const dealerId = '6123456789abcdef01234567';
const otherDealerId = '6123456789abcdef01234568';
const linkId = 'plink_TestMembership';
const paymentId = 'pay_TestMembership';
const orderId = 'order_TestMembership';
const checkoutUrl = 'https://rzp.io/test-membership';
const membershipAmount = 299900;
const paidAt = Math.floor((Date.now() - 300000) / 1000);
const reference = 'tameer_6123456789abcdef0123456789abcdef';
const checkoutPath = '/api/payment/membership/checkout';
const statusPath = '/api/payment/membership/status';
const webhookPath = '/api/payment/razorpay/webhook';
let server;
let origin;

before(async () => {
  for (const [key, value] of Object.entries(env)) {
    previousEnv[key] = process.env[key];
    process.env[key] = value;
  }
  server = require('../src/app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (server?.listening) await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  });
});

function dealer(id = dealerId, fields = {}) {
  return new User({ _id: id, role: 'dealer', isVerified: true, ...fields });
}

function mockUsers(t, ...users) {
  const records = new Map(users.map(user => [user.id, user]));
  t.mock.method(User, 'findById', async id => copy(records.get(String(id))));
}

function copy(user) {
  return user ? User.hydrate(user.toObject()) : null;
}

function mockMembershipStore(t, ...users) {
  mockUsers(t, ...users);
  function find(query) {
    const expectedReference = query['membershipCheckout.reference'];
    return users.find(user => {
      const storedReference = user.membershipCheckout?.reference;
      return (!query._id || user.id === String(query._id)) &&
        (!query.role || user.role === query.role) &&
        (query.isVerified === undefined || user.isVerified === query.isVerified) &&
        (expectedReference === undefined || expectedReference === storedReference ||
          (expectedReference?.$exists === false && storedReference === undefined));
    });
  }
  t.mock.method(User, 'findOne', async query => copy(find(query)));
  t.mock.method(User, 'findOneAndUpdate', async (query, update) => {
    const user = find(query);
    if (!user) return null;
    const activeFilter = query.$nor?.[0];
    const activeAfter = activeFilter?.$or[1]['subscriptionDetails.expiresAt'].$gt;
    const expiresAt = user.subscriptionDetails?.expiresAt;
    if (activeFilter?.isSubscribed && user.isSubscribed && (expiresAt === undefined || expiresAt > activeAfter)) return null;
    user.set(update.$set);
    return copy(user);
  });
  return t.mock.method(User, 'updateOne', async (query, update) => {
    const user = find(query);
    if (!user) return { modifiedCount: 0 };
    if (update.$set) user.set(update.$set);
    if (update.$unset?.membershipCheckout) user.set('membershipCheckout', undefined);
    return { modifiedCount: 1 };
  });
}

function session(id) {
  const token = jwt.sign({ id, version: 0 }, env.JWT_SECRET, { expiresIn: '5m' });
  return { Cookie: `tameer_session=${token}` };
}

function post(path, { id, payload, raw, headers } = {}) {
  return requestApp(`${origin}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(id ? session(id) : {}), ...headers },
    body: raw ?? JSON.stringify(payload ?? {})
  });
}

function mockGateway(t, handle) {
  return t.mock.method(global, 'fetch', async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://api.razorpay.com');
    const result = await handle(url, options);
    return result instanceof Response ? result : Response.json(result);
  });
}

function signWebhook(raw) {
  return createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex');
}

function payLink(reference, fields = {}) {
  return {
    id: linkId,
    order_id: orderId,
    reference_id: reference,
    amount: membershipAmount,
    amount_paid: membershipAmount,
    accept_partial: false,
    currency: 'INR',
    short_url: checkoutUrl,
    status: 'paid',
    ...fields
  };
}

function paidEvent(reference, paymentFields = {}, linkFields = {}) {
  return {
    event: 'payment_link.paid',
    payload: {
      payment_link: { entity: payLink(reference, linkFields) },
      payment: { entity: {
        id: paymentId,
        order_id: orderId,
        amount: membershipAmount,
        amount_refunded: 0,
        currency: 'INR',
        status: 'captured',
        captured: true,
        created_at: paidAt,
        ...paymentFields
      } }
    }
  };
}

function webhook(event, signature) {
  const raw = JSON.stringify(event, null, 2);
  return post(webhookPath, { raw, headers: { 'x-razorpay-signature': signature ?? signWebhook(raw) } });
}

test('checkout stays unavailable without provider credentials', async t => {
  delete process.env.RAZORPAY_KEY_SECRET;
  t.after(() => { process.env.RAZORPAY_KEY_SECRET = env.RAZORPAY_KEY_SECRET; });
  mockUsers(t, dealer());
  const provider = mockGateway(t, () => assert.fail('Checkout must not contact an unconfigured provider.'));

  const response = await post(checkoutPath, { id: dealerId });

  assert.equal(response.status, 503);
  assert.equal((await response.json()).success, false);
  assert.equal(provider.mock.callCount(), 0);
});

test('membership routes require a verified dealer session', async t => {
  mockMembershipStore(t, dealer(dealerId, { isVerified: false }), dealer(otherDealerId, { role: 'customer' }));
  const provider = mockGateway(t, () => assert.fail('Rejected sessions must not contact Razorpay.'));

  for (const path of [checkoutPath, statusPath]) {
    assert.equal((await post(path)).status, 401);
    assert.equal((await post(path, { id: dealerId })).status, 401);
    assert.equal((await post(path, { id: otherDealerId })).status, 403);
  }
  assert.equal(provider.mock.callCount(), 0);
});

test('checkout stores the signed-in dealer reference and uses the server amount', async t => {
  const owner = dealer();
  const other = dealer(otherDealerId, { isSubscribed: true });
  mockMembershipStore(t, owner, other);
  let link;
  const provider = mockGateway(t, (url, options) => {
    assert.equal(url.pathname, '/v1/payment_links');
    if (options.method === 'GET') {
      const reference = url.searchParams.get('reference_id');
      assert.ok(reference);
      return { payment_links: link?.reference_id === reference ? [link] : [] };
    }
    assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body);
    assert.equal(body.amount, membershipAmount);
    assert.equal(body.currency, 'INR');
    assert.equal(body.accept_partial, false);
    assert.equal(body.callback_url, 'https://example.com/complete-profile?payment=return');
    assert.match(body.reference_id, /^tameer_[a-f\d]{32}$/);
    link = payLink(body.reference_id, { amount_paid: 0, status: 'created' });
    return link;
  });

  const response = await post(checkoutPath, { id: dealerId, payload: { userId: otherDealerId, amount: 1 } });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.active, false);
  assert.equal(result.checkoutUrl, checkoutUrl);
  assert.equal(owner.membershipCheckout.reference, link.reference_id);
  assert.equal(other.membershipCheckout?.reference, undefined);
  const second = await post(checkoutPath, { id: dealerId });
  assert.equal((await second.json()).checkoutUrl, checkoutUrl);
  assert.equal(provider.mock.calls.filter(call => call.arguments[1].method === 'POST').length, 1);

  const ownStatus = await post(statusPath, { id: dealerId, payload: { userId: otherDealerId } });
  assert.deepEqual(await ownStatus.json(), { success: true, active: false, pending: true });
  const otherStatus = await post(statusPath, { id: otherDealerId, payload: { userId: dealerId } });
  assert.equal((await otherStatus.json()).active, true);
});

test('provider checkout failure does not grant membership', async t => {
  const owner = dealer();
  mockMembershipStore(t, owner);
  mockGateway(t, () => new Response('', { status: 502 }));

  const response = await post(checkoutPath, { id: dealerId });

  assert.equal(response.ok, false);
  assert.equal((await response.json()).success, false);
  assert.equal(owner.isSubscribed, false);
  assert.equal(owner.subscriptionDetails?.paymentId, undefined);
});

test('an expired membership can renew after Razorpay creates a link but times out', async t => {
  const previousExpiry = new Date(Date.now() - 60000);
  const owner = dealer(dealerId, {
    isSubscribed: true,
    subscriptionDetails: { planAmount: 999, paymentId: 'pay_PreviousMembership', expiresAt: previousExpiry }
  });
  mockMembershipStore(t, owner);
  let link;
  const provider = mockGateway(t, (url, options) => {
    assert.equal(url.pathname, '/v1/payment_links');
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      link = payLink(body.reference_id, { amount_paid: 0, status: 'created' });
      throw new DOMException('The provider response timed out.', 'TimeoutError');
    }
    assert.equal(url.searchParams.get('reference_id'), link.reference_id);
    return { payment_links: [link] };
  });

  const response = await post(checkoutPath, { id: dealerId });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, active: false, checkoutUrl });
  assert.deepEqual(provider.mock.calls.map(call => call.arguments[1].method), ['POST', 'GET']);
  const [reservation] = User.findOneAndUpdate.mock.calls;
  const activeFilter = reservation.arguments[0].$nor[0];
  assert.equal(activeFilter.isSubscribed, true);
  assert.deepEqual(activeFilter.$or[0], { 'subscriptionDetails.expiresAt': { $exists: false } });
  assert.ok(activeFilter.$or[1]['subscriptionDetails.expiresAt'].$gt instanceof Date);
  assert.equal(owner.membershipCheckout.reference, link.reference_id);
  assert.equal(owner.subscriptionDetails.expiresAt.getTime(), previousExpiry.getTime());

  assert.equal((await webhook(paidEvent(link.reference_id))).status, 204);
  assert.equal(owner.subscriptionDetails.paymentId, paymentId);
  assert.equal(owner.subscriptionDetails.expiresAt.getTime(), paidAt * 1000 + 365 * 24 * 60 * 60 * 1000);
});

test('a webhook requires the original signed body and a matching fully captured payment', async t => {
  const pending = dealer(dealerId, { membershipCheckout: { reference, expiresAt: new Date(Date.now() + 60000) } });
  const writes = mockMembershipStore(t, pending);
  const provider = mockGateway(t, () => assert.fail('Webhook verification must not make an external request.'));

  const paid = paidEvent(reference);
  const signatureForDifferentFormatting = signWebhook(JSON.stringify(paid));
  assert.equal((await webhook(paid, signatureForDifferentFormatting)).status, 400);
  for (const event of [
    paidEvent(reference, { status: 'authorized', captured: false }),
    paidEvent(reference, {}, { amount_paid: membershipAmount - 1 }),
    paidEvent('tameer_7123456789abcdef0123456789abcdef')
  ]) {
    assert.equal((await webhook(event)).status, 204);
  }

  assert.equal(pending.isSubscribed, false);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(provider.mock.callCount(), 0);
});

test('a verified payment grants one annual membership and a replay leaves its expiry intact', async t => {
  const pending = dealer(dealerId, { membershipCheckout: { reference, expiresAt: new Date(Date.now() + 60000) } });
  const other = dealer(otherDealerId);
  const writes = mockMembershipStore(t, pending, other);
  const provider = mockGateway(t, () => assert.fail('The signed payment should activate without a provider request.'));

  assert.equal((await webhook(paidEvent(reference))).status, 204);
  assert.equal(pending.isSubscribed, true);
  assert.equal(pending.subscriptionDetails.paymentId, paymentId);
  assert.equal(pending.subscriptionDetails.planAmount, 2999);
  assert.equal(pending.subscriptionDetails.subscribedAt.getTime(), paidAt * 1000);
  const expiresAt = pending.subscriptionDetails.expiresAt.getTime();
  assert.equal(expiresAt, paidAt * 1000 + 365 * 24 * 60 * 60 * 1000);
  assert.equal(pending.membershipCheckout?.reference, undefined);
  assert.equal(other.isSubscribed, false);

  assert.equal((await webhook(paidEvent(reference))).status, 204);
  assert.equal(pending.subscriptionDetails.expiresAt.getTime(), expiresAt);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(provider.mock.callCount(), 0);
});

test('signed-in status recovers a verified provider payment before the webhook arrives', async t => {
  const pending = dealer(dealerId, { membershipCheckout: { reference, expiresAt: new Date(Date.now() + 60000) } });
  const writes = mockMembershipStore(t, pending);
  mockGateway(t, url => {
    if (url.pathname === '/v1/payment_links') {
      assert.equal(url.searchParams.get('reference_id'), reference);
      return { payment_links: [payLink(reference)] };
    }
    assert.equal(url.pathname, `/v1/payment_links/${linkId}`);
    return payLink(reference, { payments: [{ payment_id: paymentId, amount: membershipAmount, status: 'captured', created_at: paidAt }] });
  });

  const response = await post(statusPath, { id: dealerId });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, active: true, pending: false });
  assert.equal(pending.subscriptionDetails.paymentId, paymentId);
  assert.equal(writes.mock.callCount(), 1);
});
