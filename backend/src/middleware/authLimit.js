const { createHmac } = require('node:crypto');
const AuthRateBucket = require('../models/AuthRateBucket');
const { reportAuthError } = require('../utils/authErrors');

async function advanceBucket(id, expiresAt) {
  const query = { _id: id };
  const update = { $inc: { count: 1 } };
  try {
    return await AuthRateBucket.findOneAndUpdate(query, {
      ...update, $setOnInsert: { expiresAt }
    }, { upsert: true, returnDocument: 'after' });
  } catch (error) {
    if (error.code !== 11000) throw error;
    return AuthRateBucket.findOneAndUpdate(query, update, { returnDocument: 'after' });
  }
}

function authLimit(scope, max, windowMs = 15 * 60 * 1000) {
  return async (req, res, next) => {
    const now = Date.now();
    const endsAt = now - (now % windowMs) + windowMs;
    try {
      const bucketId = createHmac('sha256', process.env.JWT_SECRET).update(JSON.stringify(['auth-rate-v1', scope, req.ip, endsAt])).digest('hex');
      const bucket = await advanceBucket(bucketId, new Date(endsAt));
      if (!bucket) throw new Error('Authentication rate bucket unavailable');
      if (bucket.count > max) {
        res.set('Retry-After', String(Math.ceil((endsAt - now) / 1000)));
        return res.status(429).json({ success: false, message: 'Too many requests. Please try again shortly.' });
      }
      return next();
    } catch (error) {
      reportAuthError(res, 'auth.rate_limit.unavailable', error);
      return res.status(503).json({ success: false, message: 'Account service temporarily unavailable. Please try again.' });
    }
  };
}

module.exports = authLimit;
