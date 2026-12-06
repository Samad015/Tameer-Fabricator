const { randomUUID } = require('node:crypto');
const User = require('../models/User');
const { TRIAL_PRICE_PAISE, PAYMENT_CURRENCY, hasActiveMembership, membershipExpiry } = require('../models/membership');
const razorpay = require('./razorpay');
const { getPaymentOutcome, applyPaymentOutcome } = require('./membershipPaymentEvents');
const { logFailure } = require('../utils/operationalErrors');

const OPEN_FOR_MS = 24 * 60 * 60 * 1000;
const LINK_CREATION_GRACE_MS = 15 * 1000;
const CHECKOUT_RECHECK_MS = 5 * 60 * 1000;
const CHECKOUT_MINIMUM_AGE_MS = 2 * 60 * 1000;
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

function clearCheckout(user) {
  return User.updateOne({ _id: user._id, 'membershipCheckout.reference': user.membershipCheckout.reference },
    { $unset: { membershipCheckout: 1 } });
}

function matchesCheckout(link, checkout) {
  return typeof link?.id === 'string' && LINK_ID.test(link.id) && link.reference_id === checkout.reference &&
    link.amount === (checkout.amountPaise ?? LEGACY_AMOUNT_PAISE) &&
    link.currency === PAYMENT_CURRENCY && link.accept_partial === false;
}

async function settleCheckout(user, link, payment) {
  const checkout = user.membershipCheckout;
  if (!matchesCheckout(link, checkout) || link.status !== 'paid' ||
      link.amount_paid !== link.amount || payment?.status !== 'captured' ||
      payment.amount !== link.amount || typeof payment.id !== 'string' || !PAYMENT_ID.test(payment.id) ||
      !Number.isInteger(payment.createdAt) || payment.createdAt <= 0) return false;

  const paidAt = new Date(payment.createdAt * 1000);
  const outcome = await getPaymentOutcome(payment.id, payment.amount);
  const receipt = { paymentId: payment.id, orderId: link.order_id, paymentLinkId: link.id, ...outcome };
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
    update.$set.earlyAccessStartedAt = paidAt;
  }
  const updated = await User.updateOne({ _id: user._id, ...DEALER, 'membershipCheckout.reference': checkout.reference }, update);
  if (updated.modifiedCount === 1) {
    // Catch an adjustment recorded between loading the outcome and storing the receipt.
    await applyPaymentOutcome(payment.id, payment.amount);
    return true;
  }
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
    paid: Boolean((user?.membershipContribution?.paymentId && !user.membershipContribution.paymentReversed) ||
      (user?.subscriptionDetails?.paymentLinkId && !user.subscriptionDetails.paymentReversed))
  };
}

async function startCheckout(config, id) {
  let user = await account(id);
  if (!user) return null;
  if (hasActiveMembership(user)) return { active: true };

  if (user.membershipCheckout?.reference) {
    let current = await readCheckout(config, user);
    if (!current.paid && !current.closed) {
      if (user.membershipCheckout.amountPaise === TRIAL_PRICE_PAISE) return presentTrialCheckout(config, user, current.link);
      current = await closeSupersededCheckout(config, user, current.link);
    }
    if (current.paid) {
      user = await account(id);
      if (!user || hasActiveMembership(user)) return user ? { active: true } : null;
    } else {
      await clearCheckout(user);
    }
  }

  const now = new Date();
  user = await User.findOneAndUpdate({
    ...inactiveAccount(id),
    'membershipCheckout.reference': { $exists: false }
  }, {
    $set: { membershipCheckout: {
      reference: `tameer_${randomUUID().replaceAll('-', '')}`,
      expiresAt: new Date(now.getTime() + OPEN_FOR_MS),
      amountPaise: TRIAL_PRICE_PAISE
    } }
  }, { returnDocument: 'after' });

  // A concurrent request may have reserved the checkout or completed payment first.
  user ??= await account(id);
  if (!user) return null;
  if (hasActiveMembership(user)) return { active: true };
  if (!user.membershipCheckout?.reference) throw new Error('Could not reserve the membership checkout.');
  return presentTrialCheckout(config, user);
}

async function closeSupersededCheckout(config, user, link) {
  const checkout = user.membershipCheckout;
  if (!link) {
    const reservedAt = checkout.expiresAt.getTime() - OPEN_FOR_MS;
    if (Date.now() - reservedAt < LINK_CREATION_GRACE_MS) throw new Error('A previous checkout is still being created.');
    return { closed: true };
  }
  try {
    const cancelled = await razorpay.cancelLink(config, link.id);
    if (cancelled.id === link.id && cancelled.status === 'cancelled' && matchesCheckout(cancelled, checkout)) return { closed: true };
  } catch {
    // The provider may have captured payment or completed a concurrent cancellation.
  }
  const current = await readCheckout(config, user);
  if (current.paid || current.closed) return current;
  throw new Error('Razorpay has not closed the previous checkout.');
}

async function presentTrialCheckout(config, user, link) {
  const checkout = user.membershipCheckout;
  if (checkout.amountPaise !== TRIAL_PRICE_PAISE) throw new Error('The previous checkout needs to be reconciled.');
  if (!link) {
    try {
      link = await razorpay.createLink(config, checkout, PAYMENT_CURRENCY);
    } catch (error) {
      // Recover the reserved link if Razorpay processed a timed-out or concurrent request.
      const current = await readCheckout(config, user);
      if (current.paid) return { active: hasActiveMembership(await account(user._id) || {}) };
      if (!current.link || current.closed) throw error;
      link = current.link;
    }
  }
  if (!matchesCheckout(link, checkout) || link.status !== 'created') {
    throw new Error('Razorpay has not returned a payable trial link.');
  }
  return { active: false, checkoutUrl: razorpay.checkoutUrl(link) };
}

async function applyPaidWebhook(event) {
  const link = event.payload?.payment_link?.entity;
  const payment = event.payload?.payment?.entity;
  if (!REFERENCE.test(link?.reference_id || '') || payment?.currency !== PAYMENT_CURRENCY ||
      payment.captured !== true || payment.amount_refunded !== 0 || !link.order_id || payment.order_id !== link.order_id) return;

  const user = await User.findOne({ ...DEALER, 'membershipCheckout.reference': link.reference_id });
  if (!user) {
    if (typeof payment.id === 'string' && PAYMENT_ID.test(payment.id) && Number.isSafeInteger(payment.amount)) {
      await applyPaymentOutcome(payment.id, payment.amount);
    }
    return;
  }
  await settleCheckout(user, link, {
    id: payment.id, amount: payment.amount, status: payment.status, createdAt: payment.created_at
  });
}

async function reconcilePendingCheckouts(config, now = new Date(), limit = 10) {
  const eligible = {
    ...DEALER,
    'membershipCheckout.reference': { $type: 'string' },
    'membershipCheckout.expiresAt': { $lte: new Date(now.getTime() + OPEN_FOR_MS - CHECKOUT_MINIMUM_AGE_MS) },
    $or: [
      { 'membershipCheckout.nextReconciliationAt': { $exists: false } },
      { 'membershipCheckout.nextReconciliationAt': { $lte: now } }
    ]
  };
  const result = { checked: 0, paid: 0, closed: 0, overdue: 0, failed: 0 };
  for (let index = 0; index < limit; index++) {
    const user = await User.findOneAndUpdate(eligible, {
      $set: { 'membershipCheckout.nextReconciliationAt': new Date(now.getTime() + CHECKOUT_RECHECK_MS) }
    }, { sort: { 'membershipCheckout.nextReconciliationAt': 1, _id: 1 }, timestamps: false });
    if (!user) break;
    result.checked++;
    if (user.membershipCheckout.expiresAt < now) result.overdue++;
    try {
      const current = await readCheckout(config, user);
      if (current.closed) {
        await clearCheckout(user);
        result.closed++;
      }
      if (current.paid) result.paid++;
    } catch {
      result.failed++;
    }
  }
  return result;
}

function startMembershipReconciliation() {
  let run;
  function tick() {
    const config = razorpay.getConfig();
    if (!config || run) return;
    run = reconcilePendingCheckouts(config).then(result => {
      if (result.failed || result.paid || result.overdue) console.info('membership.reconciliation', result);
    }).catch(error => logFailure('membership.reconciliation_failed', error)).finally(() => { run = undefined; });
  }
  const timer = setInterval(tick, 60_000);
  timer.unref();
  tick();
  return () => {
    clearInterval(timer);
    return run;
  };
}

module.exports = { account, startCheckout, membershipStatus, applyPaidWebhook, reconcilePendingCheckouts, startMembershipReconciliation };
