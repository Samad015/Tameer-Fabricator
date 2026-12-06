const TRIAL_PRICE_PAISE = 100;
const PAYMENT_CURRENCY = 'INR';

function membershipExpiry(now = new Date()) {
  return [
    { 'membershipContribution.paymentId': { $gt: '' }, 'membershipContribution.paymentReversed': { $ne: true } },
    { 'subscriptionDetails.expiresAt': { $gt: now }, 'subscriptionDetails.paymentReversed': { $ne: true } },
    { earlyAccessStartedAt: { $exists: false }, 'subscriptionDetails.expiresAt': { $exists: false },
      'membershipContribution.paymentReversed': { $ne: true }, 'subscriptionDetails.paymentReversed': { $ne: true } }
  ];
}

function hasActiveMembership(user, now = new Date()) {
  const expiry = user.subscriptionDetails?.expiresAt;
  const trialPayment = user.membershipContribution;
  const legacyReversed = user.subscriptionDetails?.paymentReversed === true;
  return Boolean(user.isSubscribed && ((trialPayment?.paymentId && !trialPayment.paymentReversed) ||
    (expiry && new Date(expiry) > now && !legacyReversed) ||
    (user.earlyAccessStartedAt === undefined && expiry === undefined && !trialPayment?.paymentReversed && !legacyReversed)));
}

module.exports = { TRIAL_PRICE_PAISE, PAYMENT_CURRENCY, membershipExpiry, hasActiveMembership };
