const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const authRoutes = require('./routes/authRoutes');
const { router: paymentRoutes, razorpayWebhook } = require('./routes/paymentRoutes');
const app = express();
const {security,limit} = require('./middleware/security');
const mongoose = require('mongoose');
const { logFailure, reportRequestFailure } = require('./utils/operationalErrors');
app.disable('x-powered-by');
const trustProxy = process.env.TRUST_PROXY?.trim();
app.set('trust proxy', trustProxy && !/^\d+$/.test(trustProxy) ? trustProxy : Number(trustProxy || 0));

const origins=(process.env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:8080').split(',').map(s=>s.trim());
app.use(cors({origin(origin,cb){cb(null,!origin || origins.includes(origin));},credentials:true,methods:['GET','POST','PUT','DELETE','OPTIONS']}));
app.post('/api/payment/razorpay/webhook', express.raw({ type: 'application/json', limit: '32kb' }), razorpayWebhook);
app.use(express.json({limit:'32kb'}));
app.use(security);
app.use('/api/auth', authRoutes);
app.use('/api',limit());

// API Health Check
app.get('/api/health', (req, res) => {
  res.status(mongoose.connection.readyState === 1 ? 200 : 503).json({status:mongoose.connection.readyState === 1 ? 'OK':'unavailable'});
});

app.use('/api/payment', paymentRoutes);
app.use('/api/location', require('./routes/locationRoutes'));

app.use('/api/dealers', require('./routes/dealerRoutes'));
app.use('/api/contact', require('./routes/contactRoutes'));
app.use('/api/chat', require('./routes/chatRoutes'));
app.post('/api/notify-click', (req,res) => res.status(202).json({success:true}));

// Serve Static Frontend Files in Production (Render Monorepo or Combined Setup)
if (process.env.NODE_ENV === 'production') {
  const possiblePaths = [
    path.join(__dirname, '../../frontend/dist'),
    path.join(process.cwd(), 'frontend/dist'),
    path.join(__dirname, 'frontend/dist')
  ];

  const frontendPath = possiblePaths.find(p => fs.existsSync(p)) || possiblePaths[0];
  app.use(express.static(frontendPath));

  app.use((req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    const indexPath = path.join(frontendPath, 'index.html');
    if (fs.existsSync(indexPath)) res.sendFile(indexPath);
    else res.status(404).send('Frontend build not found.');
  });
}

app.use('/api', (req,res)=>res.status(404).json({success:false,message:'API endpoint not found.'}));
app.use((error,req,res,_next)=>{
  if(res.headersSent) {
    logFailure('http.response_interrupted', error, res.locals.requestId);
    return res.destroy();
  }
  const requestStatus = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  const status=error.code===11000?409:(error.name==='ValidationError'||error.name==='CastError'||error.type==='entity.parse.failed'?400:requestStatus);
  if (status >= 500) reportRequestFailure(res, 'http.request_failed', error);
  res.status(status).json({success:false,message:status>=500?'An unexpected error occurred. Please try again.':status===409?'This account already exists.':'Invalid request. Please check your details.'});
});
module.exports = app;
