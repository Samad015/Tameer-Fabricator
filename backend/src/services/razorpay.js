const { createHmac, timingSafeEqual } = require('node:crypto');

const LINK_ID = /^plink_[A-Za-z0-9]+$/;

function getConfig() {
  const { RAZORPAY_MODE: mode, RAZORPAY_KEY_ID: keyId, RAZORPAY_KEY_SECRET: keySecret,
    RAZORPAY_WEBHOOK_SECRET: webhookSecret, RAZORPAY_RETURN_ORIGIN: origin } = process.env;
  const returnUrl = URL.parse(origin || '');
  const localTestReturn = mode === 'test' && process.env.NODE_ENV !== 'production' &&
    returnUrl?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(returnUrl.hostname);
  if (!['test', 'live'].includes(mode) || !keyId?.startsWith(`rzp_${mode}_`) ||
      !keySecret || !webhookSecret || !returnUrl || (returnUrl.protocol !== 'https:' && !localTestReturn) ||
      returnUrl.href !== `${returnUrl.origin}/`) return null;
  return { mode, keyId, keySecret, webhookSecret, callbackUrl: `${returnUrl.origin}/complete-profile?payment=return` };
}

async function request(config, path, body) {
  try {
    const response = await fetch(`https://api.razorpay.com/v1/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Basic ${Buffer.from(`${config.keyId}:${config.keySecret}`).toString('base64')}`,
        'Content-Type': 'application/json'
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
      redirect: 'error'
    });
    if (!response.ok) throw new Error(`Razorpay API returned ${response.status}`);
    return await response.json();
  } catch (cause) {
    throw new Error('Razorpay is temporarily unavailable. Please try again.', { cause });
  }
}

async function findLink(config, reference) {
  const query = new URLSearchParams({ reference_id: reference });
  const { payment_links: links } = await request(config, `payment_links?${query}`);
  return links.find(link => link.reference_id === reference) || null;
}

function fetchLink(config, id) {
  if (!LINK_ID.test(id)) throw new Error('Invalid Razorpay Payment Link ID.');
  return request(config, `payment_links/${id}`);
}

function cancelLink(config, id) {
  if (!LINK_ID.test(id)) throw new Error('Invalid Razorpay Payment Link ID.');
  return request(config, `payment_links/${id}/cancel`, {});
}

function createLink(config, { reference, expiresAt, amountPaise }, currency) {
  return request(config, 'payment_links', {
    reference_id: reference,
    amount: amountPaise,
    currency,
    accept_partial: false,
    expire_by: Math.floor(expiresAt.getTime() / 1000),
    description: 'Tameer Fabricators workshop membership trial',
    callback_url: config.callbackUrl,
    callback_method: 'get',
    notify: { sms: false, email: false },
    reminder_enable: false
  });
}

function validWebhook(body, signature, secret) {
  if (!Buffer.isBuffer(body) || typeof signature !== 'string' || !/^[a-f\d]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

function checkoutUrl(link) {
  const url = URL.parse(link.short_url || '');
  if (url?.origin !== 'https://rzp.io' || url.username || url.password) throw new Error('Invalid Razorpay checkout URL.');
  return url.href;
}

module.exports = { getConfig, findLink, fetchLink, cancelLink, createLink, validWebhook, checkoutUrl };
