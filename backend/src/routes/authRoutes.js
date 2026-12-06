const router = require('express').Router();
const c = require('../controllers/authController');
const auth = require('../middleware/verifyToken');
const authLimit = require('../middleware/authLimit');
const { limit } = require('../middleware/security');

function requireMembership(req, res, next) {
  if (!req.membershipActive) return res.status(403).json({ success: false, message: 'Activate your workshop membership with Razorpay to continue.' });
  return next();
}

router.post('/register', authLimit('registration', 12), c.register);
router.post('/verify-otp', authLimit('verification', 30), c.verifyOtp);
router.post('/login', authLimit('login', 30), c.login);
router.post('/forgot-password', authLimit('recovery-request', 12), c.forgotPassword);
router.post('/reset-password', authLimit('recovery-reset', 30), c.resetPassword);
router.post('/logout', c.logout);
router.use(limit());
router.post('/subscribe', auth, (req, res) => res.status(410).json({ success: false, message: 'Use Razorpay checkout to activate your workshop membership.' }));
router.put('/complete-profile', auth, requireMembership, c.completeProfile);
router.get('/me', auth, c.getProfile);
router.get('/profile', auth, c.getProfile);
router.get('/my-leads', auth, requireMembership, c.getMyLeads);
router.put('/update-price', auth, requireMembership, c.updatePrice);
router.put('/contact-phone', auth, c.updateContactPhone);

module.exports = router;
