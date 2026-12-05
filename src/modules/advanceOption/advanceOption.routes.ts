import { Router } from 'express';
import { authRequired } from '../../middleware/auth';
import { adminOnly } from '../../middleware/admin';
import { validate } from '../../middleware/validateRequest';
import * as controller from './advanceOption.controller';
import {
  createAdvanceOptionSchema,
  advanceOptionIdParamSchema,
  updateAdvanceOptionSchema,
} from './advanceOption.validation';

const router = Router();

/**
 * Admin-only CRUD for advance options.
 *
 * The storefront never calls these — it reads the ACTIVE list from the
 * public endpoint and sends only the chosen option's id when ordering.
 */
router.use(authRequired, adminOnly);

router.get('/', controller.listAdvanceOptionsHandler);
router.post(
  '/',
  validate(createAdvanceOptionSchema),
  controller.createAdvanceOptionHandler
);
router.put(
  '/:id',
  validate(advanceOptionIdParamSchema, 'params'),
  validate(updateAdvanceOptionSchema),
  controller.updateAdvanceOptionHandler
);
router.delete(
  '/:id',
  validate(advanceOptionIdParamSchema, 'params'),
  controller.deleteAdvanceOptionHandler
);

export default router;
