const TRIAL_PRICE_PAISE = 100;
const PAYMENT_CURRENCY = 'INR';

function membershipExpiry(now = new Date()) {
  return [
    { 'membershipContribution.paymentId': { $gt: '' } },
    { 'subscriptionDetails.expiresAt': { $gt: now } },
    { earlyAccessStartedAt: { $exists: false }, 'subscriptionDetails.expiresAt': { $exists: false } }
  ];
}

function hasActiveMembership(user, now = new Date()) {
  const expiry = user.subscriptionDetails?.expiresAt;
  return Boolean(user.isSubscribed && (user.membershipContribution?.paymentId ||
    (expiry && new Date(expiry) > now) || (user.earlyAccessStartedAt === undefined && expiry === undefined)));
}

module.exports = { TRIAL_PRICE_PAISE, PAYMENT_CURRENCY, membershipExpiry, hasActiveMembership };
