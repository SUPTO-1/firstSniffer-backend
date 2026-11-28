import { Router } from 'express';
import { authOptional, authRequired } from '../../middleware/auth';
import { rateLimiter } from '../../middleware/rateLimiter';
import { validate } from '../../middleware/validateRequest';
import * as controller from './auth.controller';
import {
  loginSchema,
  registerSchema,
  resendOtpSchema,
  verifyOtpSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
} from './auth.validation';

const router = Router();

/**
 * PUBLIC routes — no `authRequired`.
 *
 * A customer cannot be signed in yet when they are registering, verifying
 * their code, or asking for a new one, so these three endpoints must stay
 * reachable without a token.
 *
 * RATE LIMITING: the IP limiter is a coarse outer bound (it stops a bot
 * from hammering the endpoint from one address). The REAL resend limit is
 * the MongoDB-backed 3-resend / 30-minute cooldown inside
 * `otpChallenge.service`, which is per-customer and survives restarts,
 * replicas, and device changes. The two layers are complementary: the IP
 * limiter protects the server, the Mongo limiter protects the customer.
 */
router.post(
  '/register',
  rateLimiter({ windowMs: 60_000, max: 10 }),
  validate(registerSchema),
  controller.register
);
router.post(
  '/verify-otp',
  rateLimiter({ windowMs: 60_000, max: 20 }),
  validate(verifyOtpSchema),
  controller.verifyOtp
);
router.post(
  '/resend-otp',
  rateLimiter({ windowMs: 60_000, max: 20 }),
  validate(resendOtpSchema),
  controller.resendOtp
);

router.post('/login', validate(loginSchema), controller.login);
router.post('/logout', controller.logout);
router.get('/me', authRequired, controller.me);

/**
 * The session probe — "who am I, if anyone?".
 *
 * Every page in the storefront asks this question on mount, because the
 * navbar has to know whether to show "Sign in" or the customer's name.
 * Using `/me` for that meant EVERY anonymous visitor got a 401 back,
 * and the browser logged a red "Failed to load resource: 401" in the
 * console of every public page — noise that looked like a defect but
 * was the app working correctly.
 *
 * So this endpoint answers the question the client is really asking.
 * An anonymous visitor gets 200 with `data: null`; a signed-in one gets
 * 200 with their profile. Neither is an error, so neither is logged.
 *
 * `authOptional` (not `authRequired`) is what makes this possible: it
 * attaches the user when a valid cookie is present and otherwise leaves
 * the request anonymous. A STALE cookie is treated as anonymous rather
 * than as a failure — a customer with an expired session should be a
 * guest, not locked out.
 *
 * `/me` stays exactly as it was, because "give me my profile or fail"
 * is the right contract for a route a client calls WHEN it already
 * believes it is signed in.
 */
router.get('/session', authOptional, controller.session);

/**
 * Password reset.
 *
 * These are public — a customer who cannot sign in is by definition not
 * authenticated. The IP rate limiter is the coarse outer bound; the
 * attempt cap on the code itself (in `passwordReset.service`) is the
 * real defence against brute-forcing a 6-digit code.
 */
router.post(
  '/forgot-password',
  rateLimiter({ windowMs: 60_000, max: 10 }),
  validate(forgotPasswordSchema),
  controller.forgotPassword
);
router.post(
  '/reset-password',
  rateLimiter({ windowMs: 60_000, max: 20 }),
  validate(resetPasswordSchema),
  controller.resetPassword
);

export default router;
