const { createHash, randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const User = require('../models/User');

const cookieName = 'tameer_session';
const sessionSeconds = 7 * 24 * 60 * 60;

function cookieOptions() {
  return { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/' };
}

function setSession(res, user) {
  const token = jwt.sign({ id: user._id, email: user.email, version: user.tokenVersion || 0 }, process.env.JWT_SECRET, {
    algorithm: 'HS256', expiresIn: sessionSeconds, jwtid: randomUUID()
  });
  res.cookie(cookieName, token, { ...cookieOptions(), maxAge: sessionSeconds * 1000 });
}

function clearSession(res) {
  res.clearCookie(cookieName, cookieOptions());
}

function readCookie(req, name) {
  const cookie = (req.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(`${name}=`));
  return cookie?.slice(name.length + 1);
}

function readSession(req) {
  const token = readCookie(req, cookieName);
  if (!token) return null;
  const claims = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  if (!claims || typeof claims.id !== 'string' || !claims.id) return null;
  const tokenHash = createHash('sha256').update(token).digest('hex');
  return { claims, tokenHash };
}

function sessionIsRevoked(user, tokenHash) {
  return user.revokedSessions?.some(session => session.tokenHash === tokenHash);
}

async function revokeSession({ claims, tokenHash }) {
  const now = new Date();
  const expiresAt = new Date((claims.exp || now.getTime() / 1000 + sessionSeconds) * 1000);
  await User.updateOne({ _id: claims.id }, { $pull: { revokedSessions: { expiresAt: { $lte: now } } } });
  await User.updateOne({ _id: claims.id, 'revokedSessions.tokenHash': { $ne: tokenHash } }, {
    $push: { revokedSessions: { tokenHash, expiresAt } }
  });
}

module.exports = { setSession, clearSession, readCookie, readSession, sessionIsRevoked, revokeSession };
