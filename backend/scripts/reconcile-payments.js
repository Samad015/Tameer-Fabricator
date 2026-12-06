require('dotenv').config({ path: require('node:path').join(__dirname, '../.env'), quiet: true });
const mongoose = require('mongoose');
const { getConfig } = require('../src/services/razorpay');
const { reconcilePendingCheckouts } = require('../src/services/membership');

async function run() {
  const config = getConfig();
  if (!config || !process.env.MONGO_URI) throw new Error('Razorpay and database configuration are required.');
  try {
    await mongoose.connect(process.env.MONGO_URI);
    const result = await reconcilePendingCheckouts(config);
    console.info('membership.reconciliation', result);
    if (result.failed) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

run().catch(() => {
  console.error('membership.reconciliation_failed');
  process.exitCode = 1;
});
