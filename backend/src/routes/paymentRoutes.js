const { Router } = require('express');
const auth = require('../middleware/verifyToken');
const razorpay = require('../services/razorpay');
const membership = require('../services/membership');
const { recordPaymentEvent } = require('../services/membershipPaymentEvents');
const { TRIAL_PRICE_PAISE } = require('../models/membership');
const { reportRequestFailure } = require('../utils/operationalErrors');

const router = Router();
const unavailable = { success: false, message: 'Razorpay checkout is currently unavailable. Please try again later.' };
const ineligible = { success: false, message: 'A verified dealer account is required.' };
const retry = { success: false, message: 'Could not confirm the checkout. Please try again or check your payment status.' };

router.get('/membership/options', (req, res) => {
  const config = razorpay.getConfig();
  res.json({
    success: true,
    trialPricePaise: TRIAL_PRICE_PAISE,
    checkoutAvailable: Boolean(config),
    ...(config && { checkoutMode: config.mode })
  });
});

router.post('/membership/checkout', auth, async (req, res) => {
  const config = razorpay.getConfig();
  if (!config) return res.status(503).json(unavailable);
  try {
    const result = await membership.startCheckout(config, req.user.id);
    if (!result) return res.status(403).json(ineligible);
    res.json({ success: true, ...result });
  } catch (error) {
    reportRequestFailure(res, 'membership.checkout_failed', error);
    res.status(502).json(retry);
  }
});

router.post('/membership/status', auth, async (req, res) => {
  const config = razorpay.getConfig();
  try {
    const user = await membership.account(req.user.id);
    if (!user) return res.status(403).json(ineligible);
    const result = await membership.membershipStatus(config, user);
    res.json({ success: true, ...result });
  } catch (error) {
    reportRequestFailure(res, 'membership.status_failed', error);
    res.status(502).json(retry);
  }
});

async function razorpayWebhook(req, res) {
  const config = razorpay.getConfig();
  if (!config) return res.status(503).json(unavailable);
  if (!razorpay.validWebhook(req.body, req.get('X-Razorpay-Signature'), config.webhookSecret)) {
    return res.status(400).json({ success: false, message: 'Invalid Razorpay webhook signature.' });
  }

  let event;
  try {
    event = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.status(400).json({ success: false, message: 'Invalid Razorpay webhook body.' });
  }

  try {
    const type = event?.event;
    if (type === 'payment_link.paid') await membership.applyPaidWebhook(event);
    if (type === 'refund.processed' || (typeof type === 'string' && type.startsWith('payment.dispute.'))) {
      await recordPaymentEvent(event);
    }
    res.sendStatus(204);
  } catch (error) {
    reportRequestFailure(res, 'membership.webhook_failed', error);
    res.sendStatus(503);
  }
}

module.exports = { router, razorpayWebhook };
