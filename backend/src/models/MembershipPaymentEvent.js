const mongoose = require('mongoose');

const membershipPaymentEventSchema = new mongoose.Schema({
  _id: String,
  paymentId: { type: String, required: true, index: true },
  kind: { type: String, enum: ['refund', 'dispute'], required: true },
  outcome: { type: String, required: true },
  amountPaise: { type: Number, required: true },
  paymentAmountPaise: { type: Number, required: true },
  fullRefund: Boolean,
  occurredAt: { type: Date, required: true }
});

module.exports = mongoose.model('MembershipPaymentEvent', membershipPaymentEventSchema);
