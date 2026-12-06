const path = require('node:path');
const mongoose = require('mongoose');
const User = require('../src/models/User');

async function migrateVerifiedPhoneIndex(collection) {
  const [keys, options] = User.schema.indexes().find(([, index]) => index.name === 'unique_verified_phone');
  // Establish the replacement constraint before allowing duplicate unverified contacts.
  await collection.createIndex(keys, options);
  const indexes = await collection.indexes();
  for (const index of indexes) {
    const legacyPhoneIndex = index.unique && !index.partialFilterExpression &&
      Object.keys(index.key).length === 1 && index.key.phone === 1;
    if (legacyPhoneIndex) await collection.dropIndex(index.name);
  }
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '../.env'), quiet: true });
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
  try {
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false });
    await migrateVerifiedPhoneIndex(User.collection);
    console.log('Verified phone index migration completed.');
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error('Verified phone index migration failed.', error.code || error.name);
    process.exitCode = 1;
  });
}

module.exports = migrateVerifiedPhoneIndex;
