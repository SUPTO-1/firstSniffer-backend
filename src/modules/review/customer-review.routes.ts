import { Router } from 'express';
import { authRequired } from '../../middleware/auth';
import { rateLimiter } from '../../middleware/rateLimiter';
import { validate } from '../../middleware/validateRequest';
import { createProductReviewSchema } from './review.validation';
import { createProductReview } from './customer-review.controller';

/**
 * CUSTOMER review routes.
 *
 * These are mounted on the SAME router as the admin review routes but
 * BEFORE its `authRequired, adminOnly` gate — so a signed-in CUSTOMER
 * can write a review without being an admin.
 *
 * ONE kind only:
 *   POST /api/reviews/product — reviews one item of a delivered order
 *
 * A GLOBAL review (the Facebook/WhatsApp one, with photos) is NOT
 * customer-writable. Only an ADMIN can create one, through
 * `POST /api/reviews`, because the customer is identified on the review
 * by the admin — the buyer never signs in to the storefront for it.
 */
const router = Router();

/**
 * A customer may submit at most 10 reviews a minute. The per-item
 * uniqueness rules already prevent duplicate content; this stops a
 * scripted client from hammering the write path.
 */
const reviewRateLimit = rateLimiter({ windowMs: 60_000, max: 10 });

router.post(
  '/product',
  authRequired,
  reviewRateLimit,
  validate(createProductReviewSchema),
  createProductReview
);

export default router;
