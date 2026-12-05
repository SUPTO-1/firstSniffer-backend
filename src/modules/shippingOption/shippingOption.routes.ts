import { Router } from 'express';
import { authRequired } from '../../middleware/auth';
import { adminOnly } from '../../middleware/admin';
import { validate } from '../../middleware/validateRequest';
import * as controller from './shippingOption.controller';
import {
  createShippingOptionSchema,
  shippingOptionIdParamSchema,
  updateShippingOptionSchema,
} from './shippingOption.validation';

const router = Router();

/**
 * Admin-only CRUD for shipping options.
 *
 * The storefront never calls these — it reads the ACTIVE list from the
 * public endpoint and sends only the chosen option's id when ordering.
 */
router.use(authRequired, adminOnly);

router.get('/', controller.listShippingOptionsHandler);
router.post(
  '/',
  validate(createShippingOptionSchema),
  controller.createShippingOptionHandler
);
router.put(
  '/:id',
  validate(shippingOptionIdParamSchema, 'params'),
  validate(updateShippingOptionSchema),
  controller.updateShippingOptionHandler
);
router.delete(
  '/:id',
  validate(shippingOptionIdParamSchema, 'params'),
  controller.deleteShippingOptionHandler
);

export default router;
