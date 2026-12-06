const User = require('../models/User');
const { hasActiveMembership } = require('../models/membership');
const { readSession, sessionIsRevoked } = require('../services/accountSessions');
const { reportAuthError } = require('../utils/authErrors');

module.exports = async (req, res, next) => {
  let session;
  try {
    session = readSession(req);
  } catch {
    return res.status(401).json({ success: false, message: 'Invalid or expired session.' });
  }
  if (!session) return res.status(401).json({ success: false, message: 'Please log in to continue.' });

  let user;
  try {
    user = await User.findById(session.claims.id);
  } catch (error) {
    reportAuthError(res, 'auth.session.lookup', error);
    return res.status(503).json({ success: false, message: 'Account service temporarily unavailable. Please try again.' });
  }
  if (!user || !user.isVerified || (session.claims.version || 0) !== (user.tokenVersion || 0) || sessionIsRevoked(user, session.tokenHash)) {
    return res.status(401).json({ success: false, message: 'Session expired. Please log in again.' });
  }
  req.user = session.claims;
  req.membershipActive = hasActiveMembership(user);
  return next();
};
