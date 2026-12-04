const { randomUUID } = require('node:crypto');
const User = require('../models/User');
const { CONTRIBUTION_CURRENCY, hasActiveMembership, membershipExpiry } = require('../models/membership');
const razorpay = require('./razorpay');

const OPEN_FOR_MS = 24 * 60 * 60 * 1000;
const LEGACY_AMOUNT_PAISE = 299900;
const LEGACY_TERM_DAYS = 365;
const REFERENCE = /^tameer_[a-f\d]{32}$/;
const LINK_ID = /^plink_[A-Za-z0-9]+$/;
const PAYMENT_ID = /^pay_[A-Za-z0-9]+$/;
const DEALER = { role: 'dealer', isVerified: true };

function account(id) {
  return User.findOne({ _id: id, ...DEALER });
}

function inactiveAccount(id) {
  return { _id: id, ...DEALER, $nor: [{ isSubscribed: true, $or: membershipExpiry() }] };
}

async function startFreeAccess(id) {
  const user = await User.findOneAndUpdate(inactiveAccount(id), {
    $set: { isSubscribed: true, earlyAccessStartedAt: new Date() }
  }, { returnDocument: 'after' });
  return Boolean(user || await account(id));
}

function clearCheckout(user) {
  return User.updateOne({ _id: user._id, 'membershipCheckout.reference': user.membershipCheckout.reference },
    { $unset: { membershipCheckout: 1 } });
}

function matchesCheckout(link, checkout) {
  return typeof link?.id === 'string' && LINK_ID.test(link.id) && link.reference_id === checkout.reference &&
    link.amount === (checkout.amountPaise ?? LEGACY_AMOUNT_PAISE) &&
    link.currency === CONTRIBUTION_CURRENCY && link.accept_partial === false;
}

async function settleCheckout(user, link, payment) {
  const checkout = user.membershipCheckout;
  if (!matchesCheckout(link, checkout) || link.status !== 'paid' ||
      link.amount_paid !== link.amount || payment?.status !== 'captured' ||
      payment.amount !== link.amount || typeof payment.id !== 'string' || !PAYMENT_ID.test(payment.id) ||
      !Number.isInteger(payment.createdAt) || payment.createdAt <= 0) return false;

  const paidAt = new Date(payment.createdAt * 1000);
  const receipt = { paymentId: payment.id, orderId: link.order_id, paymentLinkId: link.id };
  const update = {
    $set: { isSubscribed: true },
    $unset: { membershipCheckout: 1 }
  };
  if (checkout.amountPaise === undefined) {
    update.$set.subscriptionDetails = {
      ...receipt,
      planAmount: LEGACY_AMOUNT_PAISE / 100,
      paymentMethod: 'Razorpay',
      subscribedAt: paidAt,
      expiresAt: new Date(paidAt.getTime() + LEGACY_TERM_DAYS * OPEN_FOR_MS)
    };
  } else {
    update.$set.membershipContribution = { ...receipt, amountPaise: payment.amount, paidAt };
    update.$min = { earlyAccessStartedAt: paidAt };
  }
  const updated = await User.updateOne({ _id: user._id, ...DEALER, 'membershipCheckout.reference': checkout.reference }, update);
  if (updated.modifiedCount === 1) return true;
  const current = await account(user._id);
  return payment.id === (checkout.amountPaise === undefined
    ? current?.subscriptionDetails?.paymentId : current?.membershipContribution?.paymentId);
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
    const paid = await settleCheckout(user, detail, payment && {
      id: payment.payment_id, amount: payment.amount, status: payment.status, createdAt: payment.created_at
    });
    if (!paid) throw new Error('Razorpay has not confirmed the full payment.');
    return { paid };
  }
  const closed = ['cancelled', 'expired'].includes(link.status);
  return { link, closed };
}

async function membershipStatus(config, user) {
  let pending = Boolean(user.membershipCheckout?.reference);
  if (pending && config) {
    const current = await readCheckout(config, user);
    if (current.closed) await clearCheckout(user);
    if (current.paid) user = await account(user._id);
    pending = !current.closed && !current.paid;
  }
  return {
    active: Boolean(user && hasActiveMembership(user)),
    pending,
    paid: Boolean(user?.membershipContribution?.paymentId || user?.subscriptionDetails?.paymentLinkId)
  };
}

async function startCheckout(config, id, amountPaise) {
  let user = await account(id);
  if (!user) return null;
  if (hasActiveMembership(user)) return { active: true };

  if (user.membershipCheckout?.reference) {
    const current = await readCheckout(config, user);
    if (current.paid) return { active: hasActiveMembership(await account(id) || {}) };
    if (!current.closed) {
      return resumeCheckout(config, user, amountPaise, current.link);
    }
    await clearCheckout(user);
  }

  const now = new Date();
  user = await User.findOneAndUpdate({
    ...inactiveAccount(id),
    'membershipCheckout.reference': { $exists: false }
  }, {
    $set: { membershipCheckout: {
      reference: `tameer_${randomUUID().replaceAll('-', '')}`,
      expiresAt: new Date(now.getTime() + OPEN_FOR_MS),
      amountPaise
    } }
  }, { returnDocument: 'after' });

  // A concurrent request may have reserved the checkout or completed payment first.
  user ??= await account(id);
  if (!user) return null;
  if (hasActiveMembership(user)) return { active: true };
  if (!user.membershipCheckout?.reference) throw new Error('Could not reserve the membership checkout.');
  return resumeCheckout(config, user, amountPaise);
}

async function resumeCheckout(config, user, requestedAmount, link) {
  const checkout = user.membershipCheckout;
  if (checkout.amountPaise === undefined) {
    return { conflict: true, message: 'A previous checkout is still open. You can start your free trial now.' };
  }
  if (!link) {
    try {
      link = await razorpay.createLink(config, checkout, CONTRIBUTION_CURRENCY);
    } catch (error) {
      // Recover the reserved link if Razorpay processed a timed-out or concurrent request.
      const current = await readCheckout(config, user);
      if (current.paid) return { active: true };
      if (!current.link || current.closed) throw error;
      link = current.link;
    }
  }
  if (!matchesCheckout(link, checkout) || link.status !== 'created') {
    throw new Error('Razorpay has not returned a payable contribution link.');
  }
  const checkoutUrl = razorpay.checkoutUrl(link);
  if (requestedAmount !== checkout.amountPaise) {
    return { conflict: true, checkoutUrl, amountPaise: checkout.amountPaise, message: 'You already have a contribution checkout open for a different amount.' };
  }
  return { active: false, checkoutUrl };
}

async function applyPaidWebhook(event) {
  const link = event.payload?.payment_link?.entity;
  const payment = event.payload?.payment?.entity;
  if (!REFERENCE.test(link?.reference_id || '') || payment?.currency !== CONTRIBUTION_CURRENCY ||
      payment.captured !== true || payment.amount_refunded !== 0 || !link.order_id || payment.order_id !== link.order_id) return;

  const user = await User.findOne({ ...DEALER, 'membershipCheckout.reference': link.reference_id });
  if (!user) return;
  await settleCheckout(user, link, {
    id: payment.id, amount: payment.amount, status: payment.status, createdAt: payment.created_at
  });
}

module.exports = { account, startFreeAccess, startCheckout, membershipStatus, applyPaidWebhook };
