const User = require('../models/User');
const Lead = require('../models/Lead');
const { hasActiveMembership } = require('../models/membership');
const bcrypt = require('bcryptjs');
const sendEmail = require('../utils/email');
const challenges = require('../services/accountChallenges');
const sessions = require('../services/accountSessions');
const { authRequestId, logAuthError, reportAuthError } = require('../utils/authErrors');
const { validateEmail, validatePhone, validatePassword, validateName, verifyDomainHasMailServer } = require('../utils/validators');

// Use a valid dummy hash so missing accounts still perform a password check.
const absentAccountHash = '$2b$10$3SEGfEnZ/AJ0IWuGPbe.zuh5CC1aeby/0mJI1ReNjiM1mavLPb7Pi';
const invalidCredentials = { success: false, message: 'Invalid credentials. Please check and try again.' };
const invalidVerification = { success: false, message: 'Invalid or expired verification code. Request a new one if needed.' };
const invalidReset = { success: false, message: 'Invalid or expired reset code.' };
const recoveryAcknowledgement = { success: true, message: 'If the account can be recovered, a reset code will be sent.' };
const signupCookie = 'tameer_signup';

function signupCookieOptions() {
  return { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/api/auth' };
}

function signedInUser(user) {
  return {
    id: user._id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    companyName: user.companyName,
    isSubscribed: hasActiveMembership(user),
    isProfileComplete: user.isProfileComplete
  };
}

exports.register = async (req, res) => {
  try {
    const { name, email, password, phone, companyName } = req.body || {};
    const nameCheck = validateName(name, 'Full name');
    if (!nameCheck.valid) return res.status(400).json({ success: false, field: 'name', message: nameCheck.message });
    const emailCheck = validateEmail(email);
    if (!emailCheck.valid) return res.status(400).json({ success: false, field: 'email', message: emailCheck.message });
    const phoneCheck = validatePhone(phone);
    if (!phoneCheck.valid) return res.status(400).json({ success: false, field: 'phone', message: phoneCheck.message });
    const passwordCheck = validatePassword(password);
    if (!passwordCheck.valid) return res.status(400).json({ success: false, field: 'password', message: passwordCheck.message });

    let cleanCompanyName;
    if (typeof companyName === 'string' && companyName.trim()) {
      const companyCheck = validateName(companyName, 'Workshop name');
      if (!companyCheck.valid) return res.status(400).json({ success: false, field: 'companyName', message: companyCheck.message });
      cleanCompanyName = companyCheck.value;
    }

    let user = await User.findOne({ email: emailCheck.value });
    let code;
    if (user) {
      if (user.isVerified) {
        return res.status(409).json({ success: false, field: 'email', message: 'This email is already registered. Please log in instead.' });
      }
      // A new signup code and its browser cookie belong to these exact credentials.
      const challenge = await challenges.issueChallenge(user, 'verify', {
        name: nameCheck.value,
        phone: phoneCheck.value,
        isPhoneVerified: false,
        ...(cleanCompanyName ? { companyName: cleanCompanyName } : {}),
        password: await bcrypt.hash(password, 10)
      });
      if (!challenge) {
        res.set('Retry-After', String(challenges.resendDelayMs / 1000));
        return res.status(429).json({ success: false, message: 'Please wait a minute before requesting another verification code.' });
      }
      ({ user, code } = challenge);
    } else {
      if (!await verifyDomainHasMailServer(emailCheck.value)) {
        return res.status(400).json({ success: false, field: 'email', message: 'This email domain does not appear to accept mail. Please check for typos.' });
      }
      user = new User({
        name: nameCheck.value,
        email: emailCheck.value,
        phone: phoneCheck.value,
        companyName: cleanCompanyName,
        password: await bcrypt.hash(password, 10)
      });
      const challenge = challenges.newChallenge(user._id, 'verify');
      user.set(challenge.fields);
      code = challenge.code;
      await user.save();
    }

    const delivered = await sendEmail({
      toEmail: user.email,
      toName: user.name,
      subject: 'Your Verification OTP - Tameer Fabricators',
      textContent: `Your account verification code is ${code}. It expires in 10 minutes. If you did not request this, please ignore this email.`
    });
    if (!delivered) {
      return res.status(503).json({ success: false, message: 'Verification email could not be delivered. Please retry registration in a minute.' });
    }
    res.cookie(signupCookie, user.otpChallengeId, { ...signupCookieOptions(), expires: user.otpExpires });
    return res.status(200).json({ success: true, message: 'Registration successful! OTP sent to your email.', email: user.email });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ success: false, message: 'These details already belong to an account.' });
    reportAuthError(res, 'auth.registration', error);
    return res.status(503).json({ success: false, message: 'Registration is temporarily unavailable. Please try again.' });
  }
};

exports.verifyOtp = async (req, res) => {
  try {
    const { email, otp } = req.body || {};
    const emailCheck = validateEmail(email);
    const code = typeof otp === 'string' || typeof otp === 'number' ? String(otp).trim() : '';
    if (!emailCheck.valid || !/^\d{6}$/.test(code)) {
      return res.status(400).json(invalidVerification);
    }
    const user = await User.findOne({ email: emailCheck.value, isVerified: false });
    const filter = challenges.challengeFilter(user, 'verify');
    if (!filter || !user.otpChallengeId || sessions.readCookie(req, signupCookie) !== user.otpChallengeId) {
      return res.status(400).json(invalidVerification);
    }
    if (!challenges.matchesChallenge(user, code)) {
      await challenges.recordWrongAttempt(filter);
      return res.status(400).json(invalidVerification);
    }
    const verified = await User.findOneAndUpdate(filter, {
      $set: { isVerified: true }, $unset: challenges.clearedChallenge
    }, { returnDocument: 'after' });
    if (!verified) return res.status(400).json(invalidVerification);

    res.clearCookie(signupCookie, signupCookieOptions());
    sessions.setSession(res, verified);
    return res.status(200).json({ success: true, message: 'Account verified successfully!', token: null, user: signedInUser(verified) });
  } catch (error) {
    reportAuthError(res, 'auth.verification', error);
    return res.status(503).json({ success: false, message: 'Verification is temporarily unavailable. Please try again.' });
  }
};

async function sendRecoveryCode(email) {
  const user = await User.findOne({ email, isVerified: true });
  if (!user) return;
  const challenge = await challenges.issueChallenge(user, 'reset');
  if (!challenge) return;
  await sendEmail({
    toEmail: challenge.user.email,
    toName: challenge.user.name,
    subject: 'Reset your Tameer password',
    textContent: `Your reset code is ${challenge.code}. It expires in 10 minutes.`
  });
}

exports.forgotPassword = (req, res) => {
  const emailCheck = validateEmail(req.body?.email);
  if (!emailCheck.valid) return res.status(400).json({ success: false, message: emailCheck.message });

  const requestId = authRequestId(res);
  setImmediate(() => {
    sendRecoveryCode(emailCheck.value).catch(error => logAuthError(requestId, 'auth.recovery.delivery', error));
  });
  return res.json(recoveryAcknowledgement);
};

exports.resetPassword = async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body || {};
    const checkedEmail = validateEmail(email);
    const checkedPassword = validatePassword(newPassword);
    if (!checkedPassword.valid) return res.status(400).json({ success: false, message: checkedPassword.message });
    if (!checkedEmail.valid || typeof otp !== 'string' || !/^\d{6}$/.test(otp)) return res.status(400).json(invalidReset);

    const user = await User.findOne({ email: checkedEmail.value, isVerified: true });
    const filter = challenges.challengeFilter(user, 'reset');
    if (!filter) return res.status(400).json(invalidReset);
    if (!challenges.matchesChallenge(user, otp)) {
      await challenges.recordWrongAttempt(filter);
      return res.status(400).json(invalidReset);
    }
    const password = await bcrypt.hash(newPassword, 10);
    // The password hash happens outside Mongo. Recheck expiry at the write.
    filter.otpExpires = { $gt: new Date() };
    const result = await User.updateOne(filter, {
      $set: { password }, $inc: { tokenVersion: 1 }, $unset: challenges.clearedChallenge
    });
    if (result.modifiedCount !== 1) return res.status(400).json(invalidReset);

    sessions.clearSession(res);
    return res.json({ success: true, message: 'Password updated. Please log in.' });
  } catch (error) {
    reportAuthError(res, 'auth.recovery.reset', error);
    return res.status(503).json({ success: false, message: 'Password reset is temporarily unavailable. Please try again.' });
  }
};

exports.logout = async (req, res) => {
  let session;
  try {
    session = sessions.readSession(req);
  } catch {
    // An invalid or expired cookie can be discarded without a database write.
  }
  try {
    if (session) await sessions.revokeSession(session);
    sessions.clearSession(res);
    return res.json({ success: true });
  } catch (error) {
    reportAuthError(res, 'auth.logout', error);
    return res.status(503).json({ success: false, message: 'Unable to log out. Please try again.' });
  }
};

exports.updateContactPhone = async (req, res) => {
  try {
    const checkedPhone = validatePhone(req.body?.phone);
    if (!checkedPhone.valid) return res.status(400).json({ success: false, field: 'phone', message: checkedPhone.message });
    await User.updateOne({ _id: req.user.id, phone: { $ne: checkedPhone.value } }, {
      $set: { phone: checkedPhone.value, isPhoneVerified: false }
    });
    return res.json({ success: true, phone: checkedPhone.value });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ success: false, message: 'This contact number cannot be saved yet.' });
    reportAuthError(res, 'auth.phone.update', error);
    return res.status(503).json({ success: false, message: 'Unable to update your contact number. Please try again.' });
  }
};

// Complete dealer profile
exports.completeProfile = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;

    const {
      companyName, businessName, businessType, category, experienceYears,
      address, landmark, area, city, state, pincode,
      perKgPrice, pricingDetails, pricingHighlight, servicesOffered, services,
      gstin, pan, udyamNumber
    } = req.body;

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const textFields = ['companyName', 'businessName', 'businessType', 'category', 'address', 'landmark', 'area', 'city', 'state', 'pincode', 'pricingDetails', 'pricingHighlight', 'servicesOffered', 'services', 'gstin', 'pan', 'udyamNumber'];
    for (const field of textFields) {
      if (req.body[field] !== undefined && typeof req.body[field] !== 'string') {
        return res.status(400).json({success:false, field, message:'Please enter text for this field.'});
      }
    }

    // Validate pincode when provided
    if (pincode && !/^\d{6}$/.test(String(pincode).trim())) {
      return res.status(400).json({ success: false, field: 'pincode', message: 'Pincode must be 6 digits.' });
    }

    // Validate GSTIN format when provided (15 chars, standard Indian format)
    if (gstin && gstin.trim() && !/^\d{2}[A-Z]{5}\d{4}[A-Z]{1}[A-Z\d]{1}[Z]{1}[A-Z\d]{1}$/.test(gstin.trim().toUpperCase())) {
      return res.status(400).json({ success: false, field: 'gstin', message: 'Please enter a valid 15-character GSTIN.' });
    }

    // Validate PAN format when provided
    if (pan && pan.trim() && !/^[A-Z]{5}\d{4}[A-Z]{1}$/.test(pan.trim().toUpperCase())) {
      return res.status(400).json({ success: false, field: 'pan', message: 'Please enter a valid 10-character PAN.' });
    }

    if (perKgPrice !== undefined && perKgPrice !== null && perKgPrice !== '') {
      const numericPrice = Number(perKgPrice);
      if (isNaN(numericPrice) || numericPrice <= 0 || numericPrice > 100000) {
        return res.status(400).json({ success: false, field: 'perKgPrice', message: 'Please enter a valid per-kg price.' });
      }
    }

    // Update Profile Fields with Frontend Alias Fallbacks
    user.companyName = (companyName || businessName || user.companyName || user.name).trim();
    user.businessType = businessType || user.businessType;
    user.category = category || user.category;
    user.experienceYears = experienceYears ? String(experienceYears) : user.experienceYears;
    user.address = (address ?? user.address)?.trim();
    user.landmark = landmark || user.landmark;
    user.area = area || user.area;
    user.city = (city ?? user.city)?.trim();
    user.state = state || user.state || 'Uttar Pradesh';
    user.pincode = (pincode ?? user.pincode)?.trim();
    user.perKgPrice = perKgPrice ? Number(perKgPrice) : user.perKgPrice;
    user.pricingDetails = pricingDetails || pricingHighlight || user.pricingDetails;
    user.servicesOffered = servicesOffered || services || user.servicesOffered;
    user.gstin = gstin || user.gstin;
    user.pan = pan || user.pan;
    user.udyamNumber = udyamNumber || user.udyamNumber;

    if (!user.companyName || !user.address || !user.city || !/^[1-9]\d{5}$/.test(user.pincode || '')) return res.status(400).json({success:false,message:'Workshop name, address, city and a valid pincode are required.'});
    if (req.body.location) user.location = req.body.location;
    user.isProfileComplete = true;
    await user.save();

    const sanitizedUser = user.toJSON();
    delete sanitizedUser.password;
    delete sanitizedUser.otp;
    sanitizedUser.isSubscribed = hasActiveMembership(user);

    return res.status(200).json({
      success: true,
      message: 'Dealer workshop profile completed successfully!',
      user: sanitizedUser
    });

  } catch (error) {
    if (error.name === 'ValidationError') return res.status(400).json({ success: false, message: 'Please check your workshop profile details.' });
    reportAuthError(res, 'auth.profile.update', error);
    return res.status(503).json({ success: false, message: 'Unable to update your profile. Please try again.' });
  }
};

exports.login = async (req, res) => {
  try {
    const { email, phone, password } = req.body || {};
    // Existing credentials may predate the UTF-8 byte limit for new passwords.
    if (typeof password !== 'string' || password.length > 72 || !password) {
      return res.status(400).json({ success: false, message: 'Enter your sign-in details.' });
    }
    let query;
    if (email) {
      const checkedEmail = validateEmail(email);
      if (!checkedEmail.valid) return res.status(400).json(invalidCredentials);
      query = { email: checkedEmail.value };
    } else {
      const checkedPhone = validatePhone(phone);
      if (!checkedPhone.valid) return res.status(400).json(invalidCredentials);
      query = { phone: checkedPhone.value, isPhoneVerified: true };
    }

    const user = await User.findOne(query);
    const isMatch = await bcrypt.compare(password, user?.password || absentAccountHash);
    if (!user || !isMatch) return res.status(401).json(invalidCredentials);
    if (!user.isVerified) {
      return res.status(403).json({ success: false, message: 'Please verify your email first. You can request another code from registration.' });
    }

    sessions.setSession(res, user);
    return res.status(200).json({ success: true, message: 'Login successful!', token: null, user: signedInUser(user) });
  } catch (error) {
    reportAuthError(res, 'auth.login', error);
    return res.status(503).json({ success: false, message: 'Sign-in is temporarily unavailable. Please try again.' });
  }
};

// 6. GET ME / GET PROFILE CONTROLLER
exports.getProfile = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const user = await User.findById(userId).select('-password -otp');
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found in database' });
    }
    return res.status(200).json({ success: true, user: { ...user.toJSON(), isSubscribed: hasActiveMembership(user) } });
  } catch (error) {
    reportAuthError(res, 'auth.profile.lookup', error);
    return res.status(503).json({ success: false, message: 'Unable to load your profile. Please try again.' });
  }
};

// 7. UPDATE PER KG PRICE CONTROLLER (Dealer Self-Service)
exports.updatePrice = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { perKgPrice } = req.body;

    if (perKgPrice === undefined || perKgPrice === null || perKgPrice === '') {
      return res.status(400).json({ success: false, message: 'Per KG price is required.' });
    }

    const numericPrice = Number(perKgPrice);
    if (isNaN(numericPrice) || numericPrice <= 0) {
      return res.status(400).json({ success: false, message: 'Please enter a valid positive price.' });
    }

    if (numericPrice > 100000) {
      return res.status(400).json({ success: false, message: 'Price seems unrealistically high. Please check the value.' });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    user.perKgPrice = numericPrice;
    await user.save();

    const sanitizedUser = user.toJSON();
    delete sanitizedUser.password;
    delete sanitizedUser.otp;

    return res.status(200).json({
      success: true,
      message: 'Price updated successfully!',
      user: sanitizedUser
    });

  } catch (error) {
    if (error.name === 'ValidationError') return res.status(400).json({ success: false, message: 'Please enter a valid workshop price.' });
    reportAuthError(res, 'auth.price.update', error);
    return res.status(503).json({ success: false, message: 'Unable to update the price. Please try again.' });
  }
};

// 8. GET MY LEADS CONTROLLER (Dealer Notifications)
exports.getMyLeads = async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;

    const leads = await Lead.find({ dealer: userId }).sort({ createdAt: -1 }).limit(100);

    return res.status(200).json({
      success: true,
      count: leads.length,
      unreadCount: leads.filter((lead) => !lead.isRead).length,
      leads
    });

  } catch (error) {
    reportAuthError(res, 'auth.leads.lookup', error);
    return res.status(503).json({ success: false, message: 'Unable to load your leads. Please try again.' });
  }
};
