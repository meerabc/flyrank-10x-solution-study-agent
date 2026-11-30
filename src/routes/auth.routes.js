const express = require('express');
const { register, login } = require('../controllers/auth.controller');
const { authRateLimit } = require('../middleware/rate-limit');

const router = express.Router();

router.use(authRateLimit);

router.post('/register', register);
router.post('/login', login);

module.exports = router;