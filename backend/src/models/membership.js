const MEMBERSHIP_AMOUNT = 299900;
const MEMBERSHIP_CURRENCY = 'INR';
const MEMBERSHIP_DAYS = 365;

function membershipExpiry(now = new Date()) {
  return [
    { 'subscriptionDetails.expiresAt': { $exists: false } },
    { 'subscriptionDetails.expiresAt': { $gt: now } }
  ];
}

function hasActiveMembership(user, now = new Date()) {
  const expiry = user.subscriptionDetails?.expiresAt;
  return Boolean(user.isSubscribed && (expiry === undefined || (expiry && new Date(expiry) > now)));
}

module.exports = { MEMBERSHIP_AMOUNT, MEMBERSHIP_CURRENCY, MEMBERSHIP_DAYS, membershipExpiry, hasActiveMembership };
