const { resolve } = require('node:path');
const mongoose = require('mongoose');
const Lead = require('../src/models/Lead');
const { CHANNELS } = require('../src/services/leadDelivery');

function deliverySummary(lead) {
  const delivery = {};
  for (const channel of CHANNELS) {
    const notification = lead.notifications?.[channel];
    if (!notification) continue;
    const { status, attempts, availableAt, deliveredAt, lastFailure } = notification;
    delivery[channel] = { status, attempts, availableAt, deliveredAt, lastFailure };
  }
  return { id: String(lead._id), createdAt: lead.createdAt, requestId: lead.requestId, delivery };
}

async function listRequests(before) {
  const filter = {
    $or: [{ dealer: null }, ...CHANNELS.map(channel => ({ [`notifications.${channel}.status`]: 'failed' }))]
  };
  if (before) filter._id = { $lt: before };
  const leads = await Lead.find(filter).sort({ _id: -1 }).limit(50)
    .select('_id createdAt +requestId +notifications').lean();
  return leads.map(deliverySummary);
}

async function showRequest(id) {
  const lead = await Lead.findById(id).select('+requestId +notifications').lean();
  if (!lead) return null;
  const { name, phone, width, height, unit, shutterType, message } = lead;
  return {
    ...deliverySummary(lead), workshopId: lead.dealer, name, phone,
    width, height, unit, shutterType, message, location: Lead.coarseLocation(lead.location)
  };
}

async function requeueFailed(id) {
  const pending = { status: 'pending', attempts: 0, availableAt: new Date() };
  const requeued = [];
  for (const channel of CHANNELS) {
    const path = `notifications.${channel}`;
    const status = `${path}.status`;
    // Older general inquiries were saved without durable delivery metadata.
    const eligible = channel === 'site'
      ? { $or: [{ [status]: 'failed' }, { dealer: null, [path]: { $exists: false } }] }
      : { [status]: 'failed' };
    const result = await Lead.updateOne({ _id: id, ...eligible }, { $set: { [path]: pending } }, { timestamps: false });
    if (result.modifiedCount) requeued.push(channel);
  }
  return { requeued };
}

async function main() {
  const [command, id, ...extra] = process.argv.slice(2);
  const commands = new Map([['list', listRequests], ['show', showRequest], ['retry', requeueFailed]]);
  if (!commands.has(command) || extra.length || (id ? !mongoose.isObjectIdOrHexString(id) : command !== 'list')) {
    console.error('Usage: node backend/scripts/lead-delivery.js list [before-id] | show <id> | retry <id>');
    process.exitCode = 2;
    return;
  }
  require('dotenv').config({ path: resolve(__dirname, '../.env'), quiet: true });
  if (!process.env.MONGO_URI) {
    console.error('Set MONGO_URI to the database to inspect.');
    process.exitCode = 2;
    return;
  }
  try {
    await mongoose.connect(process.env.MONGO_URI);
    const result = await commands.get(command)(id);
    if (result === null) {
      console.error('Quote request not found.');
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify(result, null, 2));
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch(() => {
    console.error({ event: 'lead_delivery_inspection_failed', failure: 'storage_failure' });
    process.exitCode = 1;
  });
}

module.exports = { listRequests, showRequest, requeueFailed };
