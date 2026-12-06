const listedDealer = require('../models/listedDealer');
const router = require('express').Router();
const mongoose = require('mongoose');
const User = require('../models/User');
const Lead = require('../models/Lead');
const { pendingNotifications } = require('../services/leadDelivery');
const {validateName,validatePhone} = require('../utils/validators');
const { requestIdFor, logFailure } = require('../utils/operationalErrors');

router.post('/', async (req, res) => {
  const requestId = requestIdFor(res);
  const { name, phone, width, height, unit, shutterType, message, dealerId, location } = req.body ?? {};

  const nameCheck=validateName(name),phoneCheck=validatePhone(phone);
  if(!nameCheck.valid || !phoneCheck.valid) return res.status(400).json({success:false,message:nameCheck.message || phoneCheck.message});
  for(const value of [width,height]) if(value !== undefined && value !== '' && (!Number.isFinite(Number(value)) || Number(value)<=0 || Number(value)>10000)) return res.status(400).json({success:false,message:'Measurements must be positive and under 10,000.'});
  if(unit && !['Feet','Inches'].includes(unit)) return res.status(400).json({success:false,message:'Invalid measurement unit.'});
  if(shutterType && !['Manual','Gear','Motorized'].includes(shutterType)) return res.status(400).json({success:false,message:'Invalid shutter type.'});
  if(message && (typeof message!=='string' || message.length>2000)) return res.status(400).json({success:false,message:'Requirements must be under 2,000 characters.'});
  if(dealerId && !mongoose.isValidObjectId(dealerId)) return res.status(400).json({success:false,message:'Invalid dealer reference.'});
  try {
    const dealer=dealerId ? await User.findOne({_id:dealerId,...listedDealer()}) : null;
    if(dealerId && !dealer) return res.status(404).json({success:false,message:'This workshop is currently unavailable.'});
    const newLead = new Lead({
      dealer: dealer?._id,
      name: nameCheck.value,
      phone: phoneCheck.value,
      location: Lead.coarseLocation(location),
      width: width || '',
      height: height || '',
      unit: unit || 'Feet',
      shutterType: shutterType || 'Manual',
      message: message || '',
      requestId,
      notifications: pendingNotifications(dealer)
    });
    await newLead.save();

    return res.status(200).json({ success: true, message: 'Quote request submitted successfully!' });
  } catch (error) {
    logFailure('lead_persistence_failed', error, requestId);
    return res.status(500).json({ success: false, message: 'Failed to submit quote request.' });
  }
});

module.exports = router;
