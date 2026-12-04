const { membershipExpiry } = require('./membership');

// Older subscriptions stored only the active flag. Honor any recorded expiry.
module.exports = function listedDealer() {
  return {
    role: 'dealer',
    isVerified: true,
    isProfileComplete: true,
    isSubscribed: true,
    $or: membershipExpiry()
  };
};
