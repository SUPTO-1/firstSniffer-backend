import { Router } from 'express';
import { authRequired } from '../../middleware/auth';
import { adminOnly } from '../../middleware/admin';
import { validate } from '../../middleware/validateRequest';
import * as controller from './review.controller';
import customerReviewRoutes from './customer-review.routes';
import {
  createReviewSchema,
  listReviewQuerySchema,
  reviewIdParamSchema,
  updateReviewSchema,
} from './review.validation';

const router = Router();

/**
 * CUSTOMER routes first.
 *
 * Mounted BEFORE the admin gate below, so they are protected by
 * `authRequired` (a signed-in customer) but NOT by `adminOnly`.
 */
router.use('/', customerReviewRoutes);

/**
 * Everything below this line is admin-only.
 */
router.use(authRequired, adminOnly);

router.get('/', validate(listReviewQuerySchema, 'query'), controller.listReviews);
router.post('/', validate(createReviewSchema), controller.createReview);

/**
 * The orders of one customer, with their lines.
 *
 * Registered BEFORE `/:id` so the literal path wins over the id param.
 */
router.get('/customer-orders', controller.listCustomerOrders);

router.get('/:id', validate(reviewIdParamSchema, 'params'), controller.getReview);
router.put(
  '/:id',
  validate(reviewIdParamSchema, 'params'),
  validate(updateReviewSchema),
  controller.updateReview
);
router.delete('/:id', validate(reviewIdParamSchema, 'params'), controller.removeReview);
router.patch('/:id/approve', validate(reviewIdParamSchema, 'params'), controller.approveReview);
router.patch('/:id/reject', validate(reviewIdParamSchema, 'params'), controller.rejectReview);

export default router;
