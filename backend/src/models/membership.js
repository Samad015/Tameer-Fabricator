const MINIMUM_CONTRIBUTION_PAISE = 100;
const CONTRIBUTION_CURRENCY = 'INR';

function membershipExpiry(now = new Date()) {
  return [
    { earlyAccessStartedAt: { $type: 'date' } },
    { 'subscriptionDetails.expiresAt': { $exists: false } },
    { 'subscriptionDetails.expiresAt': { $gt: now } }
  ];
}

function hasActiveMembership(user, now = new Date()) {
  const expiry = user.subscriptionDetails?.expiresAt;
  return Boolean(user.isSubscribed && (user.earlyAccessStartedAt || expiry === undefined || (expiry && new Date(expiry) > now)));
}

module.exports = { MINIMUM_CONTRIBUTION_PAISE, CONTRIBUTION_CURRENCY, membershipExpiry, hasActiveMembership };
