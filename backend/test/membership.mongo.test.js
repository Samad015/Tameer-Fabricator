const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { test } = require('node:test');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const mongoUri = process.env.MONGO_INTEGRATION_URI;

test('an actual database activates only the paid dealer and preserves one receipt', { skip: !mongoUri }, async (t) => {
  const jwtSecret = 'synthetic-membership-ci-session-secret';
  const webhookSecret = 'synthetic-membership-ci-webhook-secret';
  Object.assign(process.env, {
    NODE_ENV: 'test',
    JWT_SECRET: jwtSecret,
    RAZORPAY_MODE: 'test',
    RAZORPAY_KEY_ID: 'rzp_test_ci',
    RAZORPAY_KEY_SECRET: 'synthetic-membership-ci-provider-key',
    RAZORPAY_WEBHOOK_SECRET: webhookSecret,
    RAZORPAY_RETURN_ORIGIN: 'https://example.test'
  });

  const app = require('../src/app');
  const User = require('../src/models/User');
  await mongoose.connect(mongoUri, { dbName: `tameer_ci_${randomUUID().replaceAll('-', '')}`, serverSelectionTimeoutMS: 5000 });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    try {
      await mongoose.connection.dropDatabase();
    } finally {
      await mongoose.disconnect();
    }
  });
  await once(server, 'listening');
  await User.init();

  const [dealer, otherDealer] = await User.create([
    { name: 'Trial dealer', email: 'trial@example.test', phone: '9876543210', password: 'test', isVerified: true },
    { name: 'Another dealer', email: 'other@example.test', phone: '9876543211', password: 'test', isVerified: true }
  ]);
  const appFetch = global.fetch;
  const origin = `http://127.0.0.1:${server.address().port}`;
  const session = user => ({ Cookie: `tameer_session=${jwt.sign({ id: user.id, version: 0 }, jwtSecret)}` });
  const getLeads = user => appFetch(`${origin}/api/auth/my-leads`, { headers: session(user) });
  assert.equal((await getLeads(dealer)).status, 403);

  let link;
  t.mock.method(global, 'fetch', async (url, request) => {
    assert.equal(url, 'https://api.razorpay.com/v1/payment_links');
    assert.equal(request.method, 'POST');
    const payload = JSON.parse(request.body);
    assert.equal(payload.amount, 100);
    assert.equal(payload.currency, 'INR');
    link = {
      id: 'plink_Integration', order_id: 'order_Integration', reference_id: payload.reference_id,
      status: 'created', amount: 100, amount_paid: 0, currency: 'INR', accept_partial: false,
      short_url: 'https://rzp.io/ci-test-only'
    };
    return Response.json(link);
  });
  const checkout = await appFetch(`${origin}/api/payment/membership/checkout`, {
    method: 'POST', headers: session(dealer)
  });
  assert.equal(checkout.status, 200);
  assert.deepEqual(await checkout.json(), { success: true, active: false, checkoutUrl: link.short_url });
  assert.equal((await getLeads(dealer)).status, 403);

  const body = JSON.stringify({
    event: 'payment_link.paid',
    payload: {
      payment_link: { entity: { ...link, status: 'paid', amount_paid: 100 } },
      payment: { entity: {
        id: 'pay_Integration', order_id: link.order_id, amount: 100, amount_refunded: 0,
        currency: 'INR', status: 'captured', captured: true, created_at: Math.floor(Date.now() / 1000)
      } }
    }
  });
  const signature = createHmac('sha256', webhookSecret).update(body).digest('hex');
  const sendPayment = () => appFetch(`${origin}/api/payment/razorpay/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': signature }, body
  });
  assert.equal((await sendPayment()).status, 204);
  const paid = await User.findById(dealer.id).lean();
  assert.equal(paid.isSubscribed, true);
  assert.equal(paid.membershipContribution.paymentId, 'pay_Integration');
  assert.equal(paid.membershipCheckout, undefined);
  assert.equal((await getLeads(dealer)).status, 200);
  assert.equal((await getLeads(otherDealer)).status, 403);

  assert.equal((await sendPayment()).status, 204);
  const replayed = await User.findById(dealer.id).lean();
  assert.deepEqual(replayed.membershipContribution, paid.membershipContribution);
  assert.equal(await User.countDocuments({ 'membershipContribution.paymentId': 'pay_Integration' }), 1);
});
