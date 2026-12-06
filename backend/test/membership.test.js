const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { once } = require('node:events');
const jwt = require('jsonwebtoken');
const User = require('../src/models/User');
const listedDealer = require('../src/models/listedDealer');
const { hasActiveMembership } = require('../src/models/membership');
const MembershipPaymentEvent = require('../src/models/MembershipPaymentEvent');
const { reconcilePendingCheckouts } = require('../src/services/membership');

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
const trialAmount = 100;
const priorContributionAmount = 5250;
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

function matchesFilter(user, filter) {
  return Object.entries(filter).every(([path, expected]) => {
    if (path === '$or') return expected.some(condition => matchesFilter(user, condition));
    if (path === '$nor') return expected.every(condition => !matchesFilter(user, condition));
    const actual = user.get(path);
    if (path === '_id') return String(actual) === String(expected);
    if (!expected || typeof expected !== 'object') return actual === expected;
    return Object.entries(expected).every(([operator, value]) => {
      if (operator === '$exists') return (actual !== undefined) === value;
      if (operator === '$gt') return actual > value;
      if (operator === '$lte') return actual <= value;
      if (operator === '$ne') return actual !== value;
      if (operator === '$type') return typeof actual === value;
      assert.fail(`Unsupported filter operator ${operator}`);
    });
  });
}

function mockMembershipStore(t, ...users) {
  mockUsers(t, ...users);
  const events = new Map();
  t.mock.method(MembershipPaymentEvent, 'updateOne', async ({ _id }, update) => {
    if (!events.has(_id)) events.set(_id, update.$setOnInsert);
  });
  t.mock.method(MembershipPaymentEvent, 'find', query => ({
    lean: async () => [...events.values()].filter(event => Object.entries(query).every(([key, value]) => event[key] === value))
  }));
  const find = query => users.find(user => matchesFilter(user, query));
  t.mock.method(User, 'findOne', async query => copy(find(query)));
  t.mock.method(User, 'findOneAndUpdate', async (query, update) => {
    const user = find(query);
    if (!user) return null;
    user.set(update.$set);
    return copy(user);
  });
  return t.mock.method(User, 'updateOne', async (query, update) => {
    const user = find(query);
    if (!user) return { modifiedCount: 0 };
    if (update.$set) user.set(update.$set);
    for (const [path, value] of Object.entries(update.$max || {})) {
      if (user.get(path) === undefined || user.get(path) < value) user.set(path, value);
    }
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
    body: raw ?? (payload === undefined ? undefined : JSON.stringify(payload))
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

function payLink(reference, amount = trialAmount, fields = {}) {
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

function paidEvent(reference, amount = trialAmount, paymentFields = {}, linkFields = {}) {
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

function checkout(id = dealerId, payload) {
  return post(checkoutPath, { id, payload });
}

function removeGatewayConfig(t) {
  const settings = Object.keys(env).filter(key => key.startsWith('RAZORPAY_'));
  for (const key of settings) delete process.env[key];
  t.after(() => {
    for (const key of settings) process.env[key] = env[key];
  });
}

function reservation(amountPaise = trialAmount) {
  return { reference, amountPaise, expiresAt: new Date(Date.now() + 60000) };
}

async function assertStatus(id, state, payload) {
  const response = await post(statusPath, { id, payload });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, ...state });
}

test('public options report the server trial price and gateway availability', async t => {
  const provider = mockGateway(t, () => assert.fail('Reading payment options should not contact Razorpay.'));
  const expected = { success: true, trialPricePaise: trialAmount };
  const configured = await requestApp(origin + optionsPath);
  assert.equal(configured.status, 200);
  assert.deepEqual(await configured.json(), { ...expected, checkoutAvailable: true, checkoutMode: 'test' });

  removeGatewayConfig(t);
  const unconfigured = await requestApp(origin + optionsPath);
  assert.equal(unconfigured.status, 200);
  assert.deepEqual(await unconfigured.json(), { ...expected, checkoutAvailable: false });
  assert.equal(provider.mock.callCount(), 0);
});

test('checkout requires gateway credentials and the free enrollment endpoint is gone', async t => {
  removeGatewayConfig(t);
  const owner = dealer();
  mockMembershipStore(t, owner);
  const provider = mockGateway(t, () => assert.fail('Unconfigured checkout should not contact Razorpay.'));

  const unavailable = await checkout();
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).success, false);
  assert.equal((await post(freePath, { id: dealerId })).status, 404);
  await assertStatus(dealerId, { active: false, pending: false, paid: false });
  assert.equal(owner.earlyAccessStartedAt, undefined);
  assert.equal(provider.mock.callCount(), 0);
});

test('checkout and status require a verified dealer session', async t => {
  const unverifiedId = '6123456789abcdef01234569';
  mockMembershipStore(t, dealer(unverifiedId, { isVerified: false }), dealer(otherDealerId, { role: 'admin' }));
  const provider = mockGateway(t, () => assert.fail('Rejected sessions should not contact Razorpay.'));

  for (const path of [checkoutPath, statusPath]) {
    assert.equal((await post(path)).status, 401);
    assert.equal((await post(path, { id: unverifiedId })).status, 401);
    assert.equal((await post(path, { id: otherDealerId })).status, 403);
  }
  assert.equal(provider.mock.callCount(), 0);
});

test('the paid trial binds INR 100 paise to the authenticated account regardless of request fields', async t => {
  const owner = dealer();
  const other = dealer(otherDealerId, {
    isSubscribed: true,
    earlyAccessStartedAt: new Date(paidAt * 1000),
    membershipContribution: { paymentId: 'pay_OtherDealer', amountPaise: trialAmount, paidAt: new Date(paidAt * 1000) }
  });
  mockMembershipStore(t, owner, other);
  let link;
  const provider = mockGateway(t, (url, options) => {
    assert.equal(url.pathname, '/v1/payment_links');
    if (options.method === 'GET') {
      const lookup = url.searchParams.get('reference_id');
      return { payment_links: link?.reference_id === lookup ? [link] : [] };
    }
    assert.equal(options.method, 'POST');
    const body = JSON.parse(options.body);
    assert.equal(body.amount, trialAmount);
    assert.equal(body.currency, 'INR');
    assert.equal(body.accept_partial, false);
    assert.equal(body.callback_url, 'https://example.com/complete-profile?payment=return');
    assert.match(body.reference_id, /^tameer_[a-f\d]{32}$/);
    link = payLink(body.reference_id, trialAmount, { amount_paid: 0, status: 'created' });
    return link;
  });

  const response = await checkout(dealerId, { userId: otherDealerId, amountPaise: 1, currency: 'USD' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, active: false, checkoutUrl });
  assert.equal(owner.membershipCheckout.reference, link.reference_id);
  assert.equal(owner.membershipCheckout.amountPaise, trialAmount);
  assert.equal(other.membershipCheckout?.reference, undefined);

  const same = await checkout();
  assert.equal(same.status, 200);
  assert.equal((await same.json()).checkoutUrl, checkoutUrl);
  assert.equal(provider.mock.calls.filter(call => call.arguments[1].method === 'POST').length, 1);
  await assertStatus(dealerId, { active: false, pending: true, paid: false }, { userId: otherDealerId });
  await assertStatus(otherDealerId, { active: true, pending: false, paid: true }, { userId: dealerId });
});

test('provider checkout failure leaves the dealer trial inactive', async t => {
  const owner = dealer();
  mockMembershipStore(t, owner);
  mockGateway(t, () => new Response('', { status: 502 }));

  const response = await checkout();

  assert.equal(response.status, 502);
  assert.equal((await response.json()).success, false);
  assert.equal(owner.earlyAccessStartedAt, undefined);
  assert.equal(owner.membershipContribution?.paymentId, undefined);
});

test('checkout recovers the same ₹1 link after provider timeout and preserves old membership details', async t => {
  const previousExpiry = new Date(Date.now() - 60000);
  const previousFreeStart = new Date(paidAt * 1000 - 60000);
  const owner = dealer(dealerId, {
    isSubscribed: true,
    earlyAccessStartedAt: previousFreeStart,
    subscriptionDetails: { planAmount: 999, paymentId: 'pay_PreviousMembership', expiresAt: previousExpiry }
  });
  mockMembershipStore(t, owner);
  let link;
  const provider = mockGateway(t, (url, options) => {
    assert.equal(url.pathname, '/v1/payment_links');
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      assert.equal(body.amount, trialAmount);
      link = payLink(body.reference_id, trialAmount, { amount_paid: 0, status: 'created' });
      throw new DOMException('The provider response timed out.', 'TimeoutError');
    }
    assert.equal(url.searchParams.get('reference_id'), link.reference_id);
    return { payment_links: [link] };
  });

  const response = await checkout();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).checkoutUrl, checkoutUrl);
  assert.deepEqual(provider.mock.calls.map(call => call.arguments[1].method), ['POST', 'GET']);
  assert.equal(owner.membershipCheckout.reference, link.reference_id);
  assert.equal(owner.earlyAccessStartedAt.getTime(), previousFreeStart.getTime());
  assert.equal(hasActiveMembership(owner), false);

  assert.equal((await webhook(paidEvent(link.reference_id))).status, 204);
  assert.equal(owner.earlyAccessStartedAt.getTime(), paidAt * 1000);
  assert.equal(owner.membershipContribution.amountPaise, trialAmount);
  assert.equal(owner.subscriptionDetails.paymentId, 'pay_PreviousMembership');
  assert.equal(owner.subscriptionDetails.expiresAt.getTime(), previousExpiry.getTime());
});

test('a webhook requires the signed raw body and a fully captured payment for the stored amount', async t => {
  const pending = dealer(dealerId, { membershipCheckout: reservation() });
  const writes = mockMembershipStore(t, pending);
  const provider = mockGateway(t, () => assert.fail('Webhook processing should not contact Razorpay.'));

  const paid = paidEvent(reference);
  const signatureForDifferentFormatting = signWebhook(JSON.stringify(paid));
  assert.equal((await webhook(paid, signatureForDifferentFormatting)).status, 400);
  for (const event of [
    paidEvent(reference, trialAmount, { status: 'authorized', captured: false }),
    paidEvent(reference, trialAmount, {}, { amount_paid: trialAmount - 1 }),
    paidEvent(reference, priorContributionAmount),
    paidEvent('tameer_7123456789abcdef0123456789abcdef')
  ]) {
    assert.equal((await webhook(event)).status, 204);
  }

  assert.equal(pending.earlyAccessStartedAt, undefined);
  assert.equal(pending.membershipContribution?.paymentId, undefined);
  assert.equal(writes.mock.callCount(), 0);
  assert.equal(provider.mock.callCount(), 0);
});

test('verified ₹1 payment activates the dealer and replay does not write a second receipt', async t => {
  const pending = dealer(dealerId, { membershipCheckout: reservation() });
  const other = dealer(otherDealerId);
  const writes = mockMembershipStore(t, pending, other);
  const provider = mockGateway(t, () => assert.fail('A signed payment should not require a provider request.'));

  assert.equal((await webhook(paidEvent(reference))).status, 204);
  const startedAt = pending.earlyAccessStartedAt.getTime();
  assert.equal(pending.membershipContribution.paymentId, paymentId);
  assert.equal(pending.membershipContribution.amountPaise, trialAmount);
  assert.equal(pending.membershipContribution.paidAt.getTime(), paidAt * 1000);
  assert.equal(pending.subscriptionDetails?.expiresAt, undefined);
  assert.equal(pending.membershipCheckout?.reference, undefined);
  assert.equal(other.earlyAccessStartedAt, undefined);

  assert.equal((await webhook(paidEvent(reference))).status, 204);
  assert.equal(pending.earlyAccessStartedAt.getTime(), startedAt);
  assert.equal(writes.mock.callCount(), 1);
  await assertStatus(dealerId, { active: true, pending: false, paid: true });
  assert.equal(provider.mock.callCount(), 0);
});

test('status recovers a captured previous contribution at its recorded amount', async t => {
  const pending = dealer(dealerId, {
    membershipCheckout: reservation(priorContributionAmount),
    isSubscribed: true,
    earlyAccessStartedAt: new Date(paidAt * 1000 - 60000)
  });
  mockMembershipStore(t, pending);
  mockGateway(t, url => {
    if (url.pathname === '/v1/payment_links') {
      assert.equal(url.searchParams.get('reference_id'), reference);
      return { payment_links: [payLink(reference, priorContributionAmount)] };
    }
    assert.equal(url.pathname, `/v1/payment_links/${linkId}`);
    return payLink(reference, priorContributionAmount, { payments: [{
      payment_id: paymentId, amount: priorContributionAmount, status: 'captured', created_at: paidAt
    }] });
  });

  await assertStatus(dealerId, { active: true, pending: false, paid: true });
  assert.equal(pending.membershipContribution.paymentId, paymentId);
  assert.equal(pending.membershipContribution.amountPaise, priorContributionAmount);
});

test('an already paid annual reservation can still activate under its original terms', async t => {
  const pending = dealer(dealerId, { membershipCheckout: { reference, expiresAt: new Date(Date.now() + 60000) } });
  mockMembershipStore(t, pending);
  const provider = mockGateway(t, () => assert.fail('A signed legacy payment should not make a provider request.'));

  assert.equal((await webhook(paidEvent(reference, legacyMembershipAmount))).status, 204);
  assert.equal(pending.earlyAccessStartedAt, undefined);
  assert.equal(pending.membershipContribution?.paymentId, undefined);
  assert.equal(pending.subscriptionDetails.paymentId, paymentId);
  assert.equal(pending.subscriptionDetails.planAmount, legacyMembershipAmount / 100);
  assert.equal(pending.subscriptionDetails.expiresAt.getTime(), paidAt * 1000 + 365 * 24 * 60 * 60 * 1000);
  await assertStatus(dealerId, { active: true, pending: false, paid: true });
  assert.equal(provider.mock.callCount(), 0);
});

for (const previousAmount of [undefined, priorContributionAmount]) {
  const previousKind = previousAmount === undefined ? 'annual' : 'variable';
  test(`checkout retires an unpaid ${previousKind} link before opening the ₹1 trial link`, async t => {
    const amount = previousAmount ?? legacyMembershipAmount;
    const pending = dealer(dealerId, {
      membershipCheckout: { reference, amountPaise: previousAmount, expiresAt: new Date(Date.now() + 60000) }
    });
    mockMembershipStore(t, pending);
    const previousUrl = 'https://rzp.io/old-membership';
    const oldLink = payLink(reference, amount, { status: 'created', amount_paid: 0, short_url: previousUrl });
    const provider = mockGateway(t, (url, options) => {
      if (options.method === 'GET') {
        assert.equal(url.pathname, '/v1/payment_links');
        assert.equal(url.searchParams.get('reference_id'), reference);
        return { payment_links: [oldLink] };
      }
      if (url.pathname === `/v1/payment_links/${linkId}/cancel`) {
        assert.equal(options.method, 'POST');
        return { ...oldLink, status: 'cancelled' };
      }
      assert.equal(options.method, 'POST');
      assert.equal(url.pathname, '/v1/payment_links');
      const body = JSON.parse(options.body);
      assert.notEqual(body.reference_id, reference);
      assert.equal(body.amount, trialAmount);
      return payLink(body.reference_id, trialAmount, { id: 'plink_PaidTrial', status: 'created', amount_paid: 0 });
    });

    const response = await checkout();
    assert.equal(response.status, 200);
    assert.equal((await response.json()).checkoutUrl, checkoutUrl);
    assert.deepEqual(provider.mock.calls.map(call => [call.arguments[1].method, new URL(call.arguments[0]).pathname]), [
      ['GET', '/v1/payment_links'],
      ['POST', `/v1/payment_links/${linkId}/cancel`],
      ['POST', '/v1/payment_links']
    ]);
    assert.notEqual(pending.membershipCheckout.reference, reference);
    assert.equal(pending.membershipCheckout.amountPaise, trialAmount);
    assert.equal(pending.membershipContribution?.paymentId, undefined);
  });
}

test('checkout credits a superseded link paid during cancellation without opening a new trial link', async t => {
  const pending = dealer(dealerId, { membershipCheckout: reservation(priorContributionAmount) });
  mockMembershipStore(t, pending);
  let paymentCaptured = false;
  const provider = mockGateway(t, (url, options) => {
    if (url.pathname === `/v1/payment_links/${linkId}/cancel`) {
      assert.equal(options.method, 'POST');
      paymentCaptured = true;
      return new Response('', { status: 400 });
    }
    assert.equal(options.method, 'GET');
    if (url.pathname === '/v1/payment_links') {
      assert.equal(url.searchParams.get('reference_id'), reference);
      return { payment_links: [paymentCaptured ? payLink(reference, priorContributionAmount) :
        payLink(reference, priorContributionAmount, { status: 'created', amount_paid: 0 })] };
    }
    assert.equal(url.pathname, `/v1/payment_links/${linkId}`);
    return payLink(reference, priorContributionAmount, { payments: [{
      payment_id: paymentId, amount: priorContributionAmount, status: 'captured', created_at: paidAt
    }] });
  });

  const response = await checkout();

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, active: true });
  assert.equal(pending.membershipCheckout?.reference, undefined);
  assert.equal(pending.membershipContribution.amountPaise, priorContributionAmount);
  assert.equal(provider.mock.callCount(), 4);
});

test('the workshop and public directory exclude free-only grants and retain active paid and legacy records', () => {
  const profile = { isProfileComplete: true, isSubscribed: true };
  const previousStart = new Date(paidAt * 1000);
  const futureExpiry = new Date(Date.now() + 60000);
  const cases = [
    [dealer(dealerId, { ...profile, earlyAccessStartedAt: previousStart }), false],
    [dealer(dealerId, { ...profile, earlyAccessStartedAt: previousStart, membershipContribution: { paymentId: '' } }), false],
    [dealer(dealerId, { ...profile, earlyAccessStartedAt: previousStart, membershipContribution: { paymentId, amountPaise: trialAmount, paidAt: previousStart } }), true],
    [dealer(dealerId, { ...profile, subscriptionDetails: { paymentId, expiresAt: futureExpiry } }), true],
    [dealer(dealerId, { ...profile }), true],
    [dealer(dealerId, { ...profile, subscriptionDetails: { paymentId, expiresAt: previousStart } }), false]
  ];
  for (const [user, active] of cases) {
    assert.equal(hasActiveMembership(user), active);
    assert.equal(matchesFilter(user, listedDealer()), active);
  }
});

function refundEvent(id, amount, paymentAmount = trialAmount) {
  return {
    event: 'refund.processed', created_at: paidAt + 120,
    payload: {
      payment: { entity: { id: paymentId, amount: paymentAmount, currency: 'INR', captured: true } },
      refund: { entity: { id, payment_id: paymentId, amount, currency: 'INR', status: 'processed' } }
    }
  };
}

function disputeEvent(outcome, createdAt) {
  return {
    event: `payment.dispute.${outcome}`, created_at: createdAt,
    payload: {
      payment: { entity: { id: paymentId, amount: trialAmount, currency: 'INR' } },
      dispute: { entity: { id: 'disp_TestMembership', payment_id: paymentId, currency: 'INR', amount: trialAmount } }
    }
  };
}

test('distinct processed refunds affect the receipt once and preserve another valid membership', async t => {
  const owner = dealer(dealerId, {
    isSubscribed: true, isProfileComplete: true,
    earlyAccessStartedAt: new Date(paidAt * 1000),
    membershipContribution: { paymentId, amountPaise: trialAmount },
    subscriptionDetails: { paymentId: 'pay_LegacyOther', expiresAt: new Date(Date.now() + 60_000) }
  });
  mockMembershipStore(t, owner);
  const partial = refundEvent('rfnd_Partial', 25);
  assert.equal((await webhook(partial)).status, 204);
  assert.equal((await webhook(partial)).status, 204);
  assert.equal(owner.membershipContribution.refundedPaise, 25);
  assert.equal(owner.membershipContribution.paymentReversed, false);
  assert.equal((await webhook(refundEvent('rfnd_Remainder', 75))).status, 204);
  assert.equal(owner.membershipContribution.refundedPaise, 100);
  assert.equal(owner.membershipContribution.paymentReversed, true);
  assert.equal(hasActiveMembership(owner), true);
  owner.set('subscriptionDetails.expiresAt', new Date(paidAt * 1000));
  assert.equal(hasActiveMembership(owner), false);
  assert.equal(matchesFilter(owner, listedDealer()), false);
});

test('a terminal dispute known before payment confirmation reverses only that receipt', async t => {
  const owner = dealer(dealerId, {
    isProfileComplete: true,
    membershipCheckout: { reference, expiresAt: new Date(Date.now() + 60_000), amountPaise: trialAmount }
  });
  mockMembershipStore(t, owner);
  assert.equal((await webhook(disputeEvent('lost', paidAt + 120))).status, 204);
  assert.equal((await webhook(paidEvent(reference))).status, 204);
  assert.equal((await webhook(disputeEvent('created', paidAt + 30))).status, 204);
  assert.equal(owner.membershipContribution.paymentReversed, true);
  assert.equal(hasActiveMembership(owner), false);
  assert.deepEqual(await (await post(statusPath, { id: dealerId })).json(), { success: true, active: false, pending: false, paid: false });
});

test('won disputes preserve workshop eligibility', async t => {
  const owner = dealer(dealerId, {
    isSubscribed: true, isProfileComplete: true, membershipContribution: { paymentId, amountPaise: trialAmount }
  });
  mockMembershipStore(t, owner);
  assert.equal((await webhook(disputeEvent('won', paidAt + 120))).status, 204);
  assert.equal((await webhook(disputeEvent('created', paidAt + 30))).status, 204);
  assert.equal(hasActiveMembership(owner), true);
  assert.equal(matchesFilter(owner, listedDealer()), true);
});

test('the scheduled sweep recovers a captured checkout without a browser session or webhook', async t => {
  const owner = dealer(dealerId, { membershipCheckout: { reference, expiresAt: new Date(Date.now() + 60_000), amountPaise: trialAmount } });
  const expired = dealer(otherDealerId, { membershipCheckout: { reference: 'tameer_a123456789abcdef0123456789abcdef', expiresAt: new Date(paidAt * 1000), amountPaise: trialAmount } });
  mockMembershipStore(t, owner, expired);
  mockGateway(t, url => {
    if (url.pathname === '/v1/payment_links') return { payment_links: url.searchParams.get('reference_id') === reference ? [payLink(reference)] : [] };
    return payLink(reference, trialAmount, { payments: [{ payment_id: paymentId, amount: trialAmount, status: 'captured', created_at: paidAt }] });
  });
  assert.deepEqual(await reconcilePendingCheckouts({}), { checked: 2, paid: 1, closed: 1, overdue: 1, failed: 0 });
  assert.equal(hasActiveMembership(owner), true);
  assert.equal(hasActiveMembership(expired), false);
  assert.deepEqual(await reconcilePendingCheckouts({}), { checked: 0, paid: 0, closed: 0, overdue: 0, failed: 0 });
});
