const { after, before, mock, test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('../src/models/User');
const AuthRateBucket = require('../src/models/AuthRateBucket');
const challenges = require('../src/services/accountChallenges');
const migrateVerifiedPhoneIndex = require('../scripts/migrate-verified-phone-index');
const { validatePassword } = require('../src/utils/validators');

const jwtSecret = 'authentication-test-secret-at-least-32-characters';
const userId = '6123456789abcdef01234567';
const email = 'test-dealer@example.com';
const phone = '9876543210';
const fetchLocal = global.fetch;
let server;
let origin;

before(async () => {
  process.env.JWT_SECRET = jwtSecret;
  mock.method(AuthRateBucket, 'findOneAndUpdate', async () => ({ count: 1 }));
  server = require('../src/app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${server.address().port}/api/auth`;
});

after(async () => {
  mock.restoreAll();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
});

function request(path, { method = 'POST', payload, cookie } = {}) {
  return fetchLocal(`${origin}/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: payload === undefined ? undefined : JSON.stringify(payload)
  });
}

function syntheticAccount(fields = {}) {
  return { _id: userId, email, phone, isVerified: true, isPhoneVerified: false, tokenVersion: 0, ...fields };
}

function matches(account, query) {
  return Object.entries(query).every(([key, expected]) => {
    if (key === '$or') return expected.some(condition => matches(account, condition));
    const actual = key === 'revokedSessions.tokenHash' ? account.revokedSessions?.map(session => session.tokenHash) : account[key];
    if (expected === null) return actual == null;
    if (typeof expected !== 'object') return expected === actual;
    return Object.entries(expected).every(([operator, value]) => {
      if (operator === '$gt') return actual > value;
      if (operator === '$lt') return actual < value;
      if (operator === '$lte') return actual <= value;
      if (operator === '$exists') return value === (actual !== undefined);
      if (operator === '$ne') return Array.isArray(actual) ? !actual.includes(value) : actual !== value;
      assert.fail(`Unexpected filter operator ${operator}`);
    });
  });
}

function useAccount(t, account) {
  const findOne = t.mock.method(User, 'findOne', async query => matches(account, query) ? structuredClone(account) : null);
  t.mock.method(User, 'findById', id => {
    const result = Promise.resolve(id === account._id ? { ...account, toJSON: () => ({ ...account }) } : null);
    result.select = () => result;
    return result;
  });
  function update(query, operation) {
    if (!matches(account, query)) return false;
    Object.assign(account, operation.$set);
    for (const key of Object.keys(operation.$unset || {})) delete account[key];
    for (const [key, count] of Object.entries(operation.$inc || {})) account[key] = (account[key] || 0) + count;
    if (operation.$pull?.revokedSessions) {
      account.revokedSessions = account.revokedSessions?.filter(session => session.expiresAt > operation.$pull.revokedSessions.expiresAt.$lte);
    }
    if (operation.$push?.revokedSessions) (account.revokedSessions ||= []).push(operation.$push.revokedSessions);
    return true;
  }
  t.mock.method(User, 'findOneAndUpdate', async (query, operation) => update(query, operation) ? structuredClone(account) : null);
  t.mock.method(User, 'updateOne', async (query, operation) => ({ modifiedCount: Number(update(query, operation)) }));
  return findOne;
}

function sessionCookie(options = {}) {
  const token = jwt.sign({ id: userId }, jwtSecret, { expiresIn: '2h', ...options });
  return `tameer_session=${token}`;
}

test('asking for account recovery does not replace pending email verification', async t => {
  const verification = challenges.newChallenge(userId, 'verify');
  const account = syntheticAccount({ isVerified: false, ...verification.fields });
  const findOne = useAccount(t, account);
  const recovery = await request('forgot-password', { payload: { email } });
  assert.equal(recovery.status, 200);
  assert.equal((await recovery.json()).success, true);

  const withoutSignupCookie = await request('verify-otp', { payload: { email, otp: verification.code } });
  assert.equal(withoutSignupCookie.status, 400);
  assert.deepEqual(findOne.mock.calls[0].arguments[0], { email, isVerified: true });
  assert.equal(account.otpChallengeId, verification.fields.otpChallengeId);

  const signupCookie = `tameer_signup=${verification.fields.otpChallengeId}`;
  const verify = () => request('verify-otp', { payload: { email, otp: verification.code }, cookie: signupCookie });
  const responses = await Promise.all([verify(), verify()]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 400]);
  assert.equal(account.isVerified, true);
  assert.equal(account.otp, undefined);
  assert.match(responses.find(response => response.ok).headers.get('set-cookie'), /tameer_session=/);
});

test('password reset consumes its one-time challenge and updates credentials once', async t => {
  const recovery = challenges.newChallenge(userId, 'reset');
  const account = syntheticAccount(recovery.fields);
  useAccount(t, account);
  const newPassword = 'NewFixture1!';
  const reset = () => request('reset-password', { payload: { email, otp: recovery.code, newPassword } });

  const responses = await Promise.all([reset(), reset()]);

  assert.deepEqual(responses.map(response => response.status).sort(), [200, 400]);
  assert.equal(account.tokenVersion, 1);
  assert.equal(account.otpChallengeId, undefined);
  assert.equal(await bcrypt.compare(newPassword, account.password), true);
  assert.equal((await request('me', { method: 'GET', cookie: sessionCookie() })).status, 401);
});

test('eligible recovery issues a reset challenge through the configured email sender', { timeout: 4000 }, async t => {
  const settings = { EMAIL_PROVIDER: 'brevo', EMAIL_USER: 'sender@example.com', BREVO_API_KEY: 'fixture-provider-key', SMTP_HOST: '' };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const account = syntheticAccount();
  useAccount(t, account);
  let received;
  const delivery = new Promise(resolve => { received = resolve; });
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(new URL(url).origin, 'https://api.brevo.com');
    received(JSON.parse(options.body));
    return Response.json({ messageId: 'fixture-message' });
  });

  const response = await request('forgot-password', { payload: { email } });
  assert.equal(response.status, 200);
  const mail = await delivery;
  assert.equal(mail.to[0].email, email);
  const code = mail.textContent.match(/\b\d{6}\b/)?.[0];
  assert.ok(code);
  assert.equal(account.otpPurpose, 'reset');
  assert.notEqual(account.otp, code);
  assert.equal(challenges.matchesChallenge(account, code), true);
});

test('login uses matching public responses for unsuccessful credentials and limits phone login to verified numbers', async t => {
  const password = 'FixtureLogin1!';
  const account = syntheticAccount({ password: await bcrypt.hash(password, 10), isVerified: false });
  const findOne = useAccount(t, account);
  const absent = await request('login', { payload: { email: 'missing@example.com', password } });
  const incorrect = await request('login', { payload: { email, password: 'IncorrectFixture1!' } });
  assert.equal(absent.status, 401);
  assert.equal(incorrect.status, 401);
  assert.deepEqual(await absent.json(), await incorrect.json());

  account.isVerified = true;
  const phoneAttempt = await request('login', { payload: { phone, password } });
  assert.equal(phoneAttempt.status, 401);
  assert.deepEqual(findOne.mock.calls.at(-1).arguments[0], { phone, isPhoneVerified: true });
  const emailAttempt = await request('login', { payload: { email, password } });
  assert.equal(emailAttempt.status, 200);
  account.isPhoneVerified = true;
  assert.equal((await request('login', { payload: { phone, password } })).status, 200);
});

test('contact number correction preserves the dealer account but clears phone verification', async t => {
  const account = syntheticAccount({ isPhoneVerified: true });
  useAccount(t, account);
  const corrected = '9123456780';

  const response = await request('contact-phone', { method: 'PUT', payload: { phone: corrected }, cookie: sessionCookie() });

  assert.deepEqual(await response.json(), { success: true, phone: corrected });
  assert.equal(account.phone, corrected);
  assert.equal(account.isPhoneVerified, false);
  assert.equal(account.email, email);
});

test('signing out revokes the current session and preserves another active device session', async t => {
  const account = syntheticAccount();
  useAccount(t, account);
  const current = sessionCookie();
  const other = sessionCookie({ jwtid: 'second-fixture-session' });

  assert.equal((await request('logout', { cookie: current })).status, 200);
  assert.equal(account.revokedSessions.length, 1);
  assert.equal((await request('me', { method: 'GET', cookie: current })).status, 401);
  assert.equal((await request('me', { method: 'GET', cookie: other })).status, 200);
});

test('session lookup outages produce a retryable status without exposing driver messages', async t => {
  t.mock.method(User, 'findById', async () => { throw new Error('fixture-private-details'); });
  const log = t.mock.method(console, 'error', () => {});

  const response = await request('me', { method: 'GET', cookie: sessionCookie() });

  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /fixture-private-details/);
  assert.doesNotMatch(JSON.stringify(log.mock.calls[0].arguments), /fixture-private-details/);
  assert.equal(log.mock.calls[0].arguments[0].requestId, response.headers.get('X-Request-Id'));
});

test('scoped authentication rate limits leave normal authenticated traffic and recovery available', async t => {
  const counts = new Map();
  t.mock.method(AuthRateBucket, 'findOneAndUpdate', async ({ _id }) => {
    const count = (counts.get(_id) || 0) + 1;
    counts.set(_id, count);
    return { count };
  });
  useAccount(t, syntheticAccount());
  for (let attempt = 0; attempt < 30; attempt++) {
    assert.equal((await request('login', { payload: {} })).status, 400);
  }
  assert.equal((await request('login', { payload: {} })).status, 429);
  assert.equal((await request('forgot-password', { payload: { email: 'missing@example.com' } })).status, 200);
  assert.equal((await request('me', { method: 'GET', cookie: sessionCookie() })).status, 200);
  assert.equal((await request('logout', { cookie: sessionCookie() })).status, 200);
  assert.equal(counts.size, 2);
});

test('password validation uses UTF-8 bytes and the phone migration replaces only the old global constraint', async () => {
  assert.equal(validatePassword('Aa1!' + 'é'.repeat(34)).valid, true);
  assert.equal(validatePassword('Aa1!' + 'é'.repeat(35)).valid, false);
  const operations = [];
  const index = {
    createIndex: async (keys, options) => operations.push({ keys, options }),
    indexes: async () => [
      { name: 'phone_1', key: { phone: 1 }, unique: true },
      { name: 'email_1', key: { email: 1 }, unique: true },
      { name: 'unique_verified_phone', key: { phone: 1, isPhoneVerified: 1 }, unique: true }
    ],
    dropIndex: async name => operations.push(name)
  };
  await migrateVerifiedPhoneIndex(index);
  assert.deepEqual(operations[0].keys, { phone: 1, isPhoneVerified: 1 });
  assert.deepEqual(operations[0].options.partialFilterExpression, { isPhoneVerified: true });
  assert.deepEqual(operations.slice(1), ['phone_1']);
});
