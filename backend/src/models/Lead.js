const mongoose = require('mongoose');

function coarseLocation(location) {
  if (!location) return undefined;
  const city = typeof location.city === 'string' && location.city.trim();
  const state = typeof location.state === 'string' && location.state.trim();
  const pincode = typeof location.pincode === 'string' && location.pincode.trim();
  const coarse = {};
  if (city && city.length <= 120) coarse.city = city;
  if (state && state.length <= 120) coarse.state = state;
  if (pincode && /^[1-9]\d{5}$/.test(pincode)) coarse.pincode = pincode;
  return Object.keys(coarse).length ? coarse : undefined;
}

const notificationSchema = new mongoose.Schema({
  status: { type: String, enum: ['pending', 'delivering', 'delivered', 'failed'], required: true },
  availableAt: Date,
  attempts: { type: Number, default: 0 },
  claimId: String,
  deliveredAt: Date,
  lastFailure: String
}, { _id: false });

const notificationsSchema = new mongoose.Schema({
  site: notificationSchema,
  workshop: notificationSchema
}, { _id: false });

const leadSchema = new mongoose.Schema(
  {
    dealer: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: false,
      index: true
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100
    },
    phone: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100
    },
    width: {
      type: String,
      default: ''
    },
    height: {
      type: String,
      default: ''
    },
    unit: {
      type: String,
      default: 'Feet'
    },
    shutterType: {
      type: String,
      default: 'Manual'
    },
    message: {
      type: String,
      maxlength: 2000,
      default: ''
    },
    location: {
      city: { type: String, maxlength: 120 },
      state: { type: String, maxlength: 120 },
      pincode: { type: String, maxlength: 6 }
    },
    requestId: { type: String, select: false },
    notifications: { type: notificationsSchema, select: false },
    isRead: {
      type: Boolean,
      default: false
    }
  },
  {
    timestamps: true,
    toJSON: {
      transform(_, lead) {
        delete lead.requestId;
        delete lead.notifications;
        const location = coarseLocation(lead.location);
        if (location) lead.location = location;
        else delete lead.location;
        return lead;
      }
    }
  }
);

leadSchema.statics.coarseLocation = coarseLocation;
for (const channel of ['site', 'workshop']) {
  const available = `notifications.${channel}.availableAt`;
  leadSchema.index({ [available]: 1, _id: 1 }, { partialFilterExpression: { [available]: { $exists: true } } });
}

module.exports = mongoose.model('Lead', leadSchema);
