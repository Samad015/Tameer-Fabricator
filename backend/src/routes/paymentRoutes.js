const { Router } = require('express');
const auth = require('../middleware/verifyToken');
const razorpay = require('../services/razorpay');
const membership = require('../services/membership');
const { MINIMUM_CONTRIBUTION_PAISE } = require('../models/membership');

const router = Router();
const unavailable = { success: false, message: 'In-app Razorpay checkout is unavailable. You can still start for free.' };
const ineligible = { success: false, message: 'A verified dealer account is required.' };
const retry = { success: false, message: 'Could not confirm the checkout. Please try again or check your payment status.' };

router.get('/membership/options', (req, res) => {
  res.json({
    success: true,
    minimumContributionPaise: MINIMUM_CONTRIBUTION_PAISE,
    checkoutAvailable: Boolean(razorpay.getConfig()),
    paymentUrl: 'https://razorpay.me/@tameerfabricators9858'
  });
});

router.post('/membership/free', auth, async (req, res) => {
  if (!await membership.startFreeAccess(req.user.id)) return res.status(403).json(ineligible);
  res.json({ success: true, active: true });
});

router.post('/membership/checkout', auth, async (req, res) => {
  const config = razorpay.getConfig();
  if (!config) return res.status(503).json(unavailable);
  const amountPaise = req.body?.amountPaise;
  if (!Number.isSafeInteger(amountPaise) || amountPaise < MINIMUM_CONTRIBUTION_PAISE) {
    return res.status(400).json({ success: false, message: 'Choose a contribution of ₹1 or more, with up to two decimal places.' });
  }
  try {
    const result = await membership.startCheckout(config, req.user.id, amountPaise);
    if (!result) return res.status(403).json(ineligible);
    const { conflict, ...checkout } = result;
    res.status(conflict ? 409 : 200).json({ success: !conflict, ...checkout });
  } catch {
    console.error('Could not create or recover Razorpay checkout');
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
  } catch {
    console.error('Could not reconcile Razorpay membership payment');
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
    if (event?.event === 'payment_link.paid') await membership.applyPaidWebhook(event);
    res.sendStatus(204);
  } catch {
    console.error('Could not process Razorpay membership webhook');
    res.sendStatus(503);
  }
}

module.exports = { router, razorpayWebhook };
