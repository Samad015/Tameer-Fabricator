const { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } = require('node:crypto');
const User = require('../models/User');

const lifetimeMs = 10 * 60 * 1000;
const resendDelayMs = 60 * 1000;
const maxAttempts = 5;
const clearedChallenge = { otp: '', otpPurpose: '', otpChallengeId: '', otpExpires: '', otpAttempts: '' };

function digest(accountId, purpose, challengeId, code) {
  const key = process.env.AUTH_OTP_SECRET || process.env.JWT_SECRET;
  return createHmac('sha256', key).update(JSON.stringify(['account-otp-v1', String(accountId), purpose, challengeId, code])).digest('hex');
}

function newChallenge(accountId, purpose, now = Date.now()) {
  const code = String(randomInt(100000, 1000000));
  const challengeId = randomUUID();
  return { code, fields: {
    otp: digest(accountId, purpose, challengeId, code),
    otpPurpose: purpose,
    otpChallengeId: challengeId,
    otpExpires: new Date(now + lifetimeMs),
    otpAttempts: 0
  } };
}

async function issueChallenge(user, purpose, accountFields) {
  const now = Date.now();
  const challenge = newChallenge(user._id, purpose, now);
  const issued = await User.findOneAndUpdate({
    _id: user._id,
    isVerified: purpose === 'reset',
    $or: [
      { otpExpires: null },
      { otpExpires: { $lte: new Date(now + lifetimeMs - resendDelayMs) } }
    ]
  }, { $set: { ...accountFields, ...challenge.fields } }, { returnDocument: 'after' });
  return issued ? { user: issued, code: challenge.code } : null;
}

function challengeFilter(user, purpose) {
  const now = new Date();
  if (!user || user.isVerified !== (purpose === 'reset') || user.otpPurpose !== purpose || !user.otp ||
      !user.otpExpires || user.otpExpires <= now || (user.otpAttempts || 0) >= maxAttempts) return null;
  return {
    _id: user._id,
    isVerified: purpose === 'reset',
    otpPurpose: purpose,
    otp: user.otp,
    otpChallengeId: user.otpChallengeId || { $exists: false },
    otpExpires: { $gt: now },
    $or: [{ otpAttempts: { $lt: maxAttempts } }, { otpAttempts: { $exists: false } }]
  };
}

function matchesChallenge(user, code) {
  if (!/^[a-f\d]{64}$/i.test(user.otp)) return false;
  const expected = user.otpChallengeId
    ? digest(user._id, user.otpPurpose, user.otpChallengeId, code)
    : createHash('sha256').update(code).digest('hex');
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(user.otp, 'hex'));
}

async function recordWrongAttempt(filter) {
  return User.findOneAndUpdate(filter, { $inc: { otpAttempts: 1 } }, { returnDocument: 'after' });
}

module.exports = { newChallenge, issueChallenge, challengeFilter, matchesChallenge, recordWrongAttempt, clearedChallenge, maxAttempts, resendDelayMs };
