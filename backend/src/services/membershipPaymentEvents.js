const MembershipPaymentEvent = require('../models/MembershipPaymentEvent');
const User = require('../models/User');
const { PAYMENT_CURRENCY } = require('../models/membership');

const PAYMENT_ID = /^pay_[a-zA-Z\d]+$/;
const REFUND_ID = /^rfnd_[a-zA-Z\d]+$/;
const DISPUTE_ID = /^disp_[a-zA-Z\d]+$/;
const DISPUTE_OUTCOMES = new Set(['created', 'action_required', 'under_review', 'won', 'lost', 'closed']);

function parseEvent(event) {
  const payment = event.payload?.payment?.entity;
  if (!PAYMENT_ID.test(payment?.id || '') || payment.currency !== PAYMENT_CURRENCY ||
      !Number.isSafeInteger(payment.amount) || payment.amount <= 0 ||
      !Number.isInteger(event.created_at) || event.created_at <= 0) return null;

  const record = { paymentId: payment.id, paymentAmountPaise: payment.amount, occurredAt: new Date(event.created_at * 1000) };
  if (event.event === 'refund.processed') {
    const refund = event.payload?.refund?.entity;
    if (!REFUND_ID.test(refund?.id || '') || refund.payment_id !== payment.id ||
        refund.currency !== PAYMENT_CURRENCY || refund.status !== 'processed' || payment.captured !== true ||
        !Number.isSafeInteger(refund.amount) || refund.amount <= 0 || refund.amount > payment.amount) return null;
    return { ...record, _id: refund.id, kind: 'refund', outcome: 'processed', amountPaise: refund.amount,
      fullRefund: payment.status === 'refunded' && payment.amount_refunded === payment.amount };
  }

  const outcome = event.event.slice('payment.dispute.'.length);
  const dispute = event.payload?.dispute?.entity;
  if (!DISPUTE_OUTCOMES.has(outcome) || !DISPUTE_ID.test(dispute?.id || '') || dispute.payment_id !== payment.id ||
      dispute.currency !== PAYMENT_CURRENCY || !Number.isSafeInteger(dispute.amount) || dispute.amount <= 0) return null;
  return { ...record, _id: `${dispute.id}:${outcome}:${event.created_at}`, kind: 'dispute', outcome, amountPaise: dispute.amount };
}

async function getPaymentOutcome(paymentId, amountPaise) {
  const events = await MembershipPaymentEvent.find({ paymentId, paymentAmountPaise: amountPaise }).lean();
  if (!events.length) return null;

  const refundTotal = events.reduce((total, event) => total + (event.kind === 'refund' ? event.amountPaise : 0), 0);
  const refundedPaise = events.some(event => event.fullRefund) ? amountPaise : Math.min(refundTotal, amountPaise);
  // A confirmed full refund or lost dispute permanently reverses this receipt. Other receipts remain eligible.
  const paymentReversed = refundedPaise >= amountPaise || events.some(event => event.kind === 'dispute' && event.outcome === 'lost');
  return { refundedPaise, paymentReversed };
}

async function applyPaymentOutcome(paymentId, amountPaise) {
  const outcome = await getPaymentOutcome(paymentId, amountPaise);
  if (!outcome) return;
  await Promise.all(['membershipContribution', 'subscriptionDetails'].map(receipt => User.updateOne(
    { [`${receipt}.paymentId`]: paymentId },
    { $max: { [`${receipt}.refundedPaise`]: outcome.refundedPaise, [`${receipt}.paymentReversed`]: outcome.paymentReversed } },
    { timestamps: false }
  )));
}

async function recordPaymentEvent(event) {
  const record = parseEvent(event);
  if (!record) return;
  const { _id, ...fields } = record;
  try {
    await MembershipPaymentEvent.updateOne({ _id }, { $setOnInsert: fields }, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
  await applyPaymentOutcome(record.paymentId, record.paymentAmountPaise);
}

module.exports = { recordPaymentEvent, applyPaymentOutcome, getPaymentOutcome };
