require('dotenv').config({path: require('path').join(__dirname, '.env')});
const app = require('./src/app');
const connectDB = require('./src/config/db');
const { startLeadDelivery } = require('./src/services/leadDelivery');
const { startMembershipReconciliation } = require('./src/services/membership');
const mongoose = require('mongoose');
const { logFailure } = require('./src/utils/operationalErrors');
const { getEmailConfig } = require('./src/utils/email');
const PORT = process.env.PORT || 5001;

async function start(){
  if(!process.env.MONGO_URI || !process.env.JWT_SECRET || process.env.JWT_SECRET.length<32) throw new ConfigurationError('MONGO_URI and a JWT_SECRET of at least 32 characters are required.');
  if(process.env.NODE_ENV==='production' && (!process.env.CORS_ORIGINS || process.env.CORS_ORIGINS.includes('*'))) throw new ConfigurationError('Explicit CORS_ORIGINS are required in production.');
  if(process.env.NODE_ENV==='production' && !getEmailConfig()) throw new ConfigurationError('Production email requires EMAIL_USER and either complete SMTP credentials or BREVO_API_KEY.');
  await connectDB();
  const stopLeadDelivery = startLeadDelivery();
  const stopMembershipReconciliation = startMembershipReconciliation();
  const server=app.listen(PORT,()=>console.log(`Server listening on ${PORT}`));
  const shutdown=()=>{
    const stopped = Promise.allSettled([stopLeadDelivery(), stopMembershipReconciliation()]);
    server.close(async()=>{await stopped;await mongoose.disconnect();process.exit(0);});
    setTimeout(()=>process.exit(1),10000).unref();
  };
  process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
}
class ConfigurationError extends Error {}

if(require.main===module) start().catch(error=>{
  if (error instanceof ConfigurationError) console.error({ event: 'startup.invalid_configuration', message: error.message });
  else logFailure('startup.failed', error);
  process.exitCode=1;
});
module.exports=app;
