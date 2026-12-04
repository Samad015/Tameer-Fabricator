const { randomUUID } = require('node:crypto');
const User = require('../models/User');
const { MEMBERSHIP_AMOUNT, MEMBERSHIP_CURRENCY, MEMBERSHIP_DAYS, hasActiveMembership, membershipExpiry } = require('../models/membership');
const razorpay = require('./razorpay');

const OPEN_FOR_MS = 24 * 60 * 60 * 1000;
const REFERENCE = /^tameer_[a-f\d]{32}$/;
const LINK_ID = /^plink_[A-Za-z0-9]+$/;
const PAYMENT_ID = /^pay_[A-Za-z0-9]+$/;
const DEALER = { role: 'dealer', isVerified: true };

function account(id) {
  return User.findOne({ _id: id, ...DEALER });
}

function clearCheckout(user) {
  return User.updateOne({ _id: user._id, 'membershipCheckout.reference': user.membershipCheckout.reference },
    { $unset: { membershipCheckout: 1 } });
}

function matchesCheckout(link, checkout) {
  return typeof link?.id === 'string' && LINK_ID.test(link.id) && link.reference_id === checkout.reference &&
    link.amount === MEMBERSHIP_AMOUNT && link.currency === MEMBERSHIP_CURRENCY && link.accept_partial === false;
}

async function activate(user, link, payment) {
  if (!matchesCheckout(link, user.membershipCheckout) || link.status !== 'paid' ||
      link.amount_paid !== MEMBERSHIP_AMOUNT || payment?.status !== 'captured' ||
      payment.amount !== MEMBERSHIP_AMOUNT || typeof payment.id !== 'string' || !PAYMENT_ID.test(payment.id) ||
      !Number.isInteger(payment.createdAt) || payment.createdAt <= 0) return false;

  const subscribedAt = new Date(payment.createdAt * 1000);
  const expiresAt = new Date(subscribedAt.getTime() + MEMBERSHIP_DAYS * OPEN_FOR_MS);
  const updated = await User.updateOne({ _id: user._id, ...DEALER, 'membershipCheckout.reference': user.membershipCheckout.reference }, {
    $set: {
      isSubscribed: true,
      subscriptionDetails: {
        planAmount: MEMBERSHIP_AMOUNT / 100,
        paymentId: payment.id,
        orderId: link.order_id,
        paymentLinkId: link.id,
        paymentMethod: 'Razorpay',
        subscribedAt,
        expiresAt
      }
    },
    $unset: { membershipCheckout: 1 }
  });
  return updated.modifiedCount === 1 || hasActiveMembership(await account(user._id) || {});
}

async function readCheckout(config, user) {
  const checkout = user.membershipCheckout;
  const link = await razorpay.findLink(config, checkout.reference);
  if (!link) {
    return { closed: checkout.expiresAt.getTime() <= Date.now() };
  }
  if (!matchesCheckout(link, checkout)) throw new Error('Razorpay link does not match the membership checkout.');
  if (link.status === 'paid') {
    const detail = await razorpay.fetchLink(config, link.id);
    if (detail.id !== link.id) throw new Error('Razorpay returned another Payment Link.');
    const payment = detail.payments?.find(entry => entry.status === 'captured');
    const active = await activate(user, detail, payment && {
      id: payment.payment_id, amount: payment.amount, status: payment.status, createdAt: payment.created_at
    });
    if (!active) throw new Error('Razorpay has not confirmed the full payment.');
    return { active };
  }
  const closed = ['cancelled', 'expired'].includes(link.status);
  return { link, closed };
}

async function membershipStatus(config, user) {
  if (hasActiveMembership(user)) return { active: true, pending: false };
  if (!user.membershipCheckout?.reference) return { active: false, pending: false };
  const current = await readCheckout(config, user);
  if (current.closed) await clearCheckout(user);
  return { active: Boolean(current.active), pending: !current.closed && !current.active };
}

async function startCheckout(config, id) {
  let user = await account(id);
  if (!user) return null;
  if (hasActiveMembership(user)) return { active: true };

  if (user.membershipCheckout?.reference) {
    const current = await readCheckout(config, user);
    if (current.active) return { active: true };
    if (!current.closed) {
      if (current.link) return { active: false, checkoutUrl: razorpay.checkoutUrl(current.link) };
      return createCheckoutLink(config, user);
    }
    await clearCheckout(user);
  }

  const now = new Date();
  user = await User.findOneAndUpdate({
    _id: id,
    ...DEALER,
    'membershipCheckout.reference': { $exists: false },
    $nor: [{ isSubscribed: true, $or: membershipExpiry(now) }]
  }, {
    $set: { membershipCheckout: {
      reference: `tameer_${randomUUID().replaceAll('-', '')}`,
      expiresAt: new Date(now.getTime() + OPEN_FOR_MS)
    } }
  }, { returnDocument: 'after' });

  // A concurrent request may have reserved the checkout or completed payment first.
  user ??= await account(id);
  if (!user) return null;
  if (hasActiveMembership(user)) return { active: true };
  if (!user.membershipCheckout?.reference) throw new Error('Could not reserve the membership checkout.');
  return createCheckoutLink(config, user);
}

async function createCheckoutLink(config, user) {
  let link;
  try {
    link = await razorpay.createLink(config, user.membershipCheckout, MEMBERSHIP_AMOUNT, MEMBERSHIP_CURRENCY);
  } catch (error) {
    // Reuse the same reference if Razorpay created the link before a timeout or concurrent retry.
    const current = await readCheckout(config, user);
    if (current.active) return { active: true };
    if (!current.link || current.closed) throw error;
    link = current.link;
  }
  if (!matchesCheckout(link, user.membershipCheckout) || link.status !== 'created') {
    throw new Error('Razorpay has not returned a payable membership link.');
  }
  return { active: false, checkoutUrl: razorpay.checkoutUrl(link) };
}

async function applyPaidWebhook(event) {
  const link = event.payload?.payment_link?.entity;
  const payment = event.payload?.payment?.entity;
  if (!REFERENCE.test(link?.reference_id || '') || payment?.currency !== MEMBERSHIP_CURRENCY ||
      payment.captured !== true || payment.amount_refunded !== 0 || !link.order_id || payment.order_id !== link.order_id) return;

  const user = await User.findOne({ ...DEALER, 'membershipCheckout.reference': link.reference_id });
  if (!user) return;
  await activate(user, link, {
    id: payment.id, amount: payment.amount, status: payment.status, createdAt: payment.created_at
  });
}

module.exports = { account, startCheckout, membershipStatus, applyPaidWebhook };
