const { randomUUID } = require('node:crypto');
const Lead = require('../models/Lead');
const User = require('../models/User');
const sendEmail = require('../utils/email');

const CHANNELS = ['site', 'workshop'];
const LEASE_MS = 120000;
const POLL_MS = 5000;
const BATCH_SIZE = 10;
const RETRY_DELAYS_MS = [30000, 120000, 600000, 3600000, 21600000];
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[character]);

const siteInbox = () => (process.env.LEAD_INBOX_EMAIL?.trim() || process.env.EMAIL_USER?.trim());

function pendingNotifications(dealer) {
  const now = new Date();
  const workshopEmail = dealer?.email?.trim();
  const inbox = siteInbox();
  const notifications = {};
  if (workshopEmail) notifications.workshop = { status: 'pending', availableAt: now };
  if (!workshopEmail || (inbox && inbox.toLowerCase() !== workshopEmail.toLowerCase())) {
    notifications.site = { status: 'pending', availableAt: now };
  }
  return notifications;
}

async function claimNext(channel) {
  const prefix = `notifications.${channel}`;
  const due = `${prefix}.availableAt`;
  const now = new Date();
  return Lead.findOneAndUpdate({
    [`${prefix}.status`]: { $in: ['pending', 'delivering'] },
    [due]: { $lte: now }
  }, {
    $set: {
      [`${prefix}.status`]: 'delivering',
      [`${prefix}.claimId`]: randomUUID(),
      [due]: new Date(now.getTime() + LEASE_MS)
    },
    $inc: { [`${prefix}.attempts`]: 1 }
  }, {
    returnDocument: 'after',
    sort: { [due]: 1, _id: 1 },
    timestamps: false
  }).select('+notifications +requestId').lean();
}

function composeNotice(lead, dealer, toEmail, channel) {
  const workshop = dealer?.companyName || dealer?.name || (lead.dealer ? 'Listed workshop' : 'Tameer Fabricators');
  const measurement = value => value ? `${value} ${lead.unit}` : 'Not provided';
  const details = [
    ['Workshop', workshop],
    ['Customer name', lead.name],
    ['Phone', lead.phone],
    ['Width', measurement(lead.width)],
    ['Height', measurement(lead.height)],
    ['Shutter type', lead.shutterType],
    ['Requirements', lead.message || 'Not provided']
  ];
  return {
    toEmail,
    toName: channel === 'workshop' ? workshop : 'Tameer Fabricators',
    subject: 'New quote request',
    htmlContent: '<h2>New quote request</h2>' + details.map(([label, value]) =>
      `<p><strong>${label}</strong> ${escapeHtml(value)}</p>`).join('')
  };
}

async function deliver(lead, channel, send) {
  let dealer;
  if (lead.dealer) {
    try {
      dealer = await User.findById(lead.dealer).select('email companyName name').lean();
    } catch {
      if (channel === 'workshop') return 'recipient_lookup_failed';
    }
  }
  const toEmail = channel === 'site' ? siteInbox() : dealer?.email?.trim();
  if (!toEmail) return 'recipient_unavailable';
  try {
    return await send(composeNotice(lead, dealer, toEmail, channel)) ? null : 'provider_rejected';
  } catch {
    return 'provider_failed';
  }
}

async function processNext(channel, send = sendEmail) {
  const lead = await claimNext(channel);
  if (!lead) return false;

  const prefix = `notifications.${channel}`;
  const { attempts, claimId } = lead.notifications[channel];
  const failure = attempts > RETRY_DELAYS_MS.length + 1 ? 'retry_limit' : await deliver(lead, channel, send);
  const retryDelay = failure && RETRY_DELAYS_MS[attempts - 1];
  const now = new Date();
  const $unset = { [`${prefix}.claimId`]: 1 };
  const $set = { [`${prefix}.status`]: failure ? (retryDelay ? 'pending' : 'failed') : 'delivered' };
  if (failure) $set[`${prefix}.lastFailure`] = failure;
  else {
    $set[`${prefix}.deliveredAt`] = now;
    $unset[`${prefix}.lastFailure`] = 1;
  }
  if (retryDelay) $set[`${prefix}.availableAt`] = new Date(now.getTime() + retryDelay);
  else $unset[`${prefix}.availableAt`] = 1;

  const result = await Lead.updateOne({ _id: lead._id, [`${prefix}.claimId`]: claimId }, { $set, $unset }, { timestamps: false });
  if (failure && result.modifiedCount === 1) {
    console.error({
      event: retryDelay ? 'lead_delivery_retry' : 'lead_delivery_failed',
      requestId: lead.requestId || claimId,
      channel,
      attempts,
      failure
    });
  }
  return true;
}

function startLeadDelivery() {
  let active;
  let stopping = false;
  const drain = async channel => {
    for (let i = 0; i < BATCH_SIZE && !stopping; i++) {
      if (!await processNext(channel)) break;
    }
  };
  const poll = () => {
    if (active) return;
    active = Promise.allSettled(CHANNELS.map(drain)).then(results => {
      for (const result of results) {
        if (result.status === 'rejected') {
          console.error({ event: 'lead_delivery_poll_failed', requestId: randomUUID(), failure: 'storage_failure' });
        }
      }
    }).finally(() => { active = undefined; });
  };
  const timer = setInterval(poll, POLL_MS);
  timer.unref();
  poll();
  return async () => {
    stopping = true;
    clearInterval(timer);
    await active;
  };
}

module.exports = { CHANNELS, pendingNotifications, processNext, startLeadDelivery };
