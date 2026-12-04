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
const paymentUrl = 'https://razorpay.me/@tameerfabricators9858';
const contributionAmount = 5250;
const legacyMembershipAmount = 299900;
const paidAt = Math.floor((Date.now() - 300000) / 1000);
const reference = 'tameer_6123456789abcdef0123456789abcdef';
const checkoutPath = '/api/payment/membership/checkout';
const freePath = '/api/payment/membership/free';
const optionsPath = '/api/payment/membership/options';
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
    const activeAfter = activeFilter?.$or.find(filter => filter['subscriptionDetails.expiresAt']?.$gt)?.['subscriptionDetails.expiresAt'].$gt;
    const expiresAt = user.subscriptionDetails?.expiresAt;
    if (activeFilter?.isSubscribed && user.isSubscribed && (user.earlyAccessStartedAt || expiresAt === undefined || expiresAt > activeAfter)) return null;
    user.set(update.$set);
    return copy(user);
  });
  return t.mock.method(User, 'updateOne', async (query, update) => {
    const user = find(query);
    if (!user) return { modifiedCount: 0 };
    if (update.$set) user.set(update.$set);
    const startedAt = update.$min?.earlyAccessStartedAt;
    if (startedAt && (!user.earlyAccessStartedAt || startedAt < user.earlyAccessStartedAt)) user.earlyAccessStartedAt = startedAt;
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

function payLink(reference, amount = contributionAmount, fields = {}) {
  return {
    id: linkId,
    order_id: orderId,
    reference_id: reference,
    amount,
    amount_paid: amount,
    accept_partial: false,
    currency: 'INR',
    short_url: checkoutUrl,
    status: 'paid',
    ...fields
  };
}

function paidEvent(reference, amount = contributionAmount, paymentFields = {}, linkFields = {}) {
  return {
    event: 'payment_link.paid',
    payload: {
      payment_link: { entity: payLink(reference, amount, linkFields) },
      payment: { entity: {
        id: paymentId,
        order_id: orderId,
        amount,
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

function checkout(id = dealerId, amountPaise = contributionAmount, fields = {}) {
  return post(checkoutPath, { id, payload: { amountPaise, ...fields } });
}

function removeGatewayConfig(t) {
  const settings = Object.keys(env).filter(key => key.startsWith('RAZORPAY_'));
  for (const key of settings) delete process.env[key];
  t.after(() => {
    for (const key of settings) process.env[key] = env[key];
  });
}

function reservation(amountPaise = contributionAmount) {
  return { reference, amountPaise, expiresAt: new Date(Date.now() + 60000) };
}

async function assertStatus(id, state, payload) {
  const response = await post(statusPath, { id, payload });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, ...state });
}

test('public payment options show the minimum and direct link with or without gateway configuration', async t => {
  const provider = mockGateway(t, () => assert.fail('Reading payment options should not contact Razorpay.'));
  const expected = { success: true, minimumContributionPaise: 100, paymentUrl };
  const configured = await requestApp(origin + optionsPath);
  assert.equal(configured.status, 200);
  assert.deepEqual(await configured.json(), { ...expected, checkoutAvailable: true });

  removeGatewayConfig(t);
  const unconfigured = await requestApp(origin + optionsPath);
  assert.equal(unconfigured.status, 200);
  assert.deepEqual(await unconfigured.json(), { ...expected, checkoutAvailable: false });
  assert.equal(provider.mock.callCount(), 0);
});

test('a verified dealer can start free without provider credentials', async t => {
  removeGatewayConfig(t);
  const owner = dealer();
  mockMembershipStore(t, owner);
  const provider = mockGateway(t, () => assert.fail('Unconfigured checkout and free access should not contact Razorpay.'));

  const unavailable = await checkout();
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).success, false);
  const response = await post(freePath, { id: dealerId });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, active: true });
  const startedAt = owner.earlyAccessStartedAt.getTime();

  const repeat = await post(freePath, { id: dealerId });
  assert.equal(repeat.status, 200);
  assert.equal(owner.earlyAccessStartedAt.getTime(), startedAt);
  assert.equal(owner.membershipContribution?.paymentId, undefined);
  await assertStatus(dealerId, { active: true, pending: false, paid: false });
  assert.equal(provider.mock.callCount(), 0);
});

test('membership actions require a verified dealer session', async t => {
  mockMembershipStore(t, dealer(dealerId, { isVerified: false }), dealer(otherDealerId, { role: 'customer' }));
  const provider = mockGateway(t, () => assert.fail('Rejected sessions should not contact Razorpay.'));

  for (const path of [checkoutPath, statusPath, freePath]) {
    const payload = path === checkoutPath ? { amountPaise: contributionAmount } : {};
    assert.equal((await post(path, { payload })).status, 401);
    assert.equal((await post(path, { id: dealerId, payload })).status, 401);
    assert.equal((await post(path, { id: otherDealerId, payload })).status, 403);
  }
  assert.equal(provider.mock.callCount(), 0);
});

test('checkout rejects invalid contribution amounts before creating links', async t => {
  const owner = dealer();
  mockMembershipStore(t, owner);
  const provider = mockGateway(t, () => assert.fail('Invalid amounts should not reach Razorpay.'));

  for (const payload of [{}, { amountPaise: 99 }, { amountPaise: 100.5 }, { amountPaise: '100' }, { amountPaise: null }]) {
    const response = await post(checkoutPath, { id: dealerId, payload });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).success, false);
  }
  assert.equal(provider.mock.callCount(), 0);
  assert.equal(owner.membershipCheckout?.reference, undefined);
});

test('checkout binds the stored amount to the signed-in dealer and offers to resume an existing link', async t => {
  const owner = dealer();
  const other = dealer(otherDealerId, { isSubscribed: true, earlyAccessStartedAt: new Date() });
  mockMembershipStore(t, owner, other);
  let link;
  const provider = mockGateway(t, (url, options) => {
    assert.equal(url.pathname, '/v1/payment_links');
    if (options.method === 'GET') {
      const lookup = url.searchParams.get('reference_id');
      assert.ok(lookup);
      return { payment_links: link?.reference_id === lookup ? [link] : [] };
    }
    assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body);
    assert.equal(body.amount, contributionAmount);
    assert.equal(body.currency, 'INR');
    assert.equal(body.accept_partial, false);
    assert.equal(body.callback_url, 'https://example.com/complete-profile?payment=return');
    assert.match(body.reference_id, /^tameer_[a-f\d]{32}$/);
    link = payLink(body.reference_id, body.amount, { amount_paid: 0, status: 'created' });
    return link;
  });

  const response = await checkout(dealerId, contributionAmount, { userId: otherDealerId });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.active, false);
  assert.equal(result.checkoutUrl, checkoutUrl);
  assert.equal(owner.membershipCheckout.reference, link.reference_id);
  assert.equal(owner.membershipCheckout.amountPaise, contributionAmount);
  assert.equal(other.membershipCheckout?.reference, undefined);

  const same = await checkout();
  assert.equal(same.status, 200);
  assert.equal((await same.json()).checkoutUrl, checkoutUrl);
  const different = await checkout(dealerId, contributionAmount + 100);
  assert.equal(different.status, 409);
  const conflict = await different.json();
  assert.equal(conflict.success, false);
  assert.equal(conflict.checkoutUrl, checkoutUrl);
  assert.equal(conflict.amountPaise, contributionAmount);
  assert.ok(conflict.message);
  assert.equal(provider.mock.calls.filter(call => call.arguments[1].method === 'POST').length, 1);

  await assertStatus(dealerId, { active: false, pending: true, paid: false }, { userId: otherDealerId });
  await assertStatus(otherDealerId, { active: true, pending: false, paid: false }, { userId: dealerId });
});

test('provider checkout failure leaves early access and contribution inactive', async t => {
  const owner = dealer();
  mockMembershipStore(t, owner);
  mockGateway(t, () => new Response('', { status: 502 }));

  const response = await checkout();

  assert.equal(response.status, 502);
  assert.equal((await response.json()).success, false);
  assert.equal(owner.earlyAccessStartedAt, undefined);
  assert.equal(owner.membershipContribution?.paymentId, undefined);
});

test('a minimum contribution recovers the same link after a timeout and preserves old membership details', async t => {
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
      assert.equal(body.amount, 100);
      link = payLink(body.reference_id, body.amount, { amount_paid: 0, status: 'created' });
      throw new DOMException('The provider response timed out.', 'TimeoutError');
    }
    assert.equal(url.searchParams.get('reference_id'), link.reference_id);
    return { payment_links: [link] };
  });

  const response = await checkout(dealerId, 100);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).checkoutUrl, checkoutUrl);
  assert.deepEqual(provider.mock.calls.map(call => call.arguments[1].method), ['POST', 'GET']);
  assert.equal(owner.membershipCheckout.reference, link.reference_id);
  assert.equal(owner.earlyAccessStartedAt, undefined);

  assert.equal((await webhook(paidEvent(link.reference_id, 100))).status, 204);
  assert.ok(owner.earlyAccessStartedAt instanceof Date);
  assert.equal(owner.membershipContribution.amountPaise, 100);
  assert.equal(owner.subscriptionDetails.paymentId, 'pay_PreviousMembership');
  assert.equal(owner.subscriptionDetails.expiresAt.getTime(), previousExpiry.getTime());
});

test('a webhook requires the signed raw body and a fully captured contribution for the stored amount', async t => {
  const pending = dealer(dealerId, { membershipCheckout: reservation() });
  const writes = mockMembershipStore(t, pending);
  const provider = mockGateway(t, () => assert.fail('Webhook processing should not contact Razorpay.'));

  const paid = paidEvent(reference);
  const signatureForDifferentFormatting = signWebhook(JSON.stringify(paid));
  assert.equal((await webhook(paid, signatureForDifferentFormatting)).status, 400);
  for (const event of [
    paidEvent(reference, contributionAmount, { status: 'authorized', captured: false }),
    paidEvent(reference, contributionAmount, {}, { amount_paid: contributionAmount - 1 }),
    paidEvent(reference, contributionAmount + 100),
    paidEvent('tameer_7123456789abcdef0123456789abcdef')
  ]) {
    assert.equal((await webhook(event)).status, 204);
  }

  assert.equal(pending.earlyAccessStartedAt, undefined);
  assert.equal(pending.membershipContribution?.paymentId, undefined);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(provider.mock.callCount(), 0);
});

test('free access preserves a pending contribution and payment replay keeps the original access timestamp', async t => {
  const pending = dealer(dealerId, { membershipCheckout: reservation() });
  const other = dealer(otherDealerId);
  mockMembershipStore(t, pending, other);
  const provider = mockGateway(t, () => assert.fail('Free access and signed payments do not require a provider request.'));

  const free = await post(freePath, { id: dealerId });
  assert.equal(free.status, 200);
  const startedAt = pending.earlyAccessStartedAt.getTime();
  assert.equal(pending.membershipCheckout.reference, reference);

  const contributionPaidAt = Math.ceil(startedAt / 1000) + 1;
  const event = paidEvent(reference, contributionAmount, { created_at: contributionPaidAt });
  assert.equal((await webhook(event)).status, 204);
  assert.equal(pending.membershipContribution.paymentId, paymentId);
  assert.equal(pending.membershipContribution.amountPaise, contributionAmount);
  assert.equal(pending.membershipContribution.paidAt.getTime(), contributionPaidAt * 1000);
  assert.equal(pending.earlyAccessStartedAt.getTime(), startedAt);
  assert.equal(pending.subscriptionDetails?.expiresAt, undefined);
  assert.equal(pending.membershipCheckout?.reference, undefined);
  assert.equal(other.earlyAccessStartedAt, undefined);

  const writes = User.updateOne.mock.callCount();
  assert.equal((await webhook(event)).status, 204);
  assert.equal(pending.earlyAccessStartedAt.getTime(), startedAt);
  assert.equal(User.updateOne.mock.callCount(), writes);
  await assertStatus(dealerId, { active: true, pending: false, paid: true });
  assert.equal(provider.mock.callCount(), 0);
});

test('signed-in status recovers a verified contribution before its webhook arrives', async t => {
  const pending = dealer(dealerId, { membershipCheckout: reservation(), isSubscribed: true, earlyAccessStartedAt: new Date(paidAt * 1000 - 60000) });
  mockMembershipStore(t, pending);
  mockGateway(t, url => {
    if (url.pathname === '/v1/payment_links') {
      assert.equal(url.searchParams.get('reference_id'), reference);
      return { payment_links: [payLink(reference)] };
    }
    assert.equal(url.pathname, `/v1/payment_links/${linkId}`);
    return payLink(reference, contributionAmount, { payments: [{
      payment_id: paymentId, amount: contributionAmount, status: 'captured', created_at: paidAt
    }] });
  });

  await assertStatus(dealerId, { active: true, pending: false, paid: true });
  assert.equal(pending.membershipContribution.paymentId, paymentId);
  assert.equal(pending.membershipContribution.amountPaise, contributionAmount);
});

test('an unpaid legacy link is never offered again and its later verified payment retains the old terms', async t => {
  const pending = dealer(dealerId, { membershipCheckout: { reference, expiresAt: new Date(Date.now() + 60000) } });
  mockMembershipStore(t, pending);
  const provider = mockGateway(t, (url, options) => {
    assert.equal(options.method, 'GET');
    assert.equal(url.searchParams.get('reference_id'), reference);
    return { payment_links: [payLink(reference, legacyMembershipAmount, { status: 'created', amount_paid: 0 })] };
  });

  const response = await checkout();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).checkoutUrl, undefined);
  assert.equal(pending.membershipCheckout.reference, reference);
  assert.equal(provider.mock.callCount(), 1);

  assert.equal((await webhook(paidEvent(reference, legacyMembershipAmount))).status, 204);
  assert.equal(pending.earlyAccessStartedAt, undefined);
  assert.equal(pending.membershipContribution?.paymentId, undefined);
  assert.equal(pending.subscriptionDetails.paymentId, paymentId);
  assert.equal(pending.subscriptionDetails.planAmount, legacyMembershipAmount / 100);
  assert.equal(pending.subscriptionDetails.expiresAt.getTime(), paidAt * 1000 + 365 * 24 * 60 * 60 * 1000);
  await assertStatus(dealerId, { active: true, pending: false, paid: true });
});

test('a closed legacy checkout can be replaced by a new optional contribution', async t => {
  const pending = dealer(dealerId, { membershipCheckout: { reference, expiresAt: new Date(Date.now() + 60000) } });
  mockMembershipStore(t, pending);
  const provider = mockGateway(t, (url, options) => {
    assert.equal(url.pathname, '/v1/payment_links');
    if (options.method === 'GET') {
      assert.equal(url.searchParams.get('reference_id'), reference);
      return { payment_links: [payLink(reference, legacyMembershipAmount, { status: 'cancelled', amount_paid: 0 })] };
    }
    assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body);
    assert.notEqual(body.reference_id, reference);
    assert.equal(body.amount, contributionAmount);
    return payLink(body.reference_id, contributionAmount, { id: 'plink_NewContribution', status: 'created', amount_paid: 0 });
  });

  const response = await checkout();

  assert.equal(response.status, 200);
  assert.equal((await response.json()).checkoutUrl, checkoutUrl);
  assert.deepEqual(provider.mock.calls.map(call => call.arguments[1].method), ['GET', 'POST']);
  assert.notEqual(pending.membershipCheckout.reference, reference);
  assert.equal(pending.membershipCheckout.amountPaise, contributionAmount);
  assert.equal(pending.earlyAccessStartedAt, undefined);
});
