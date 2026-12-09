import { Router } from 'express';
import { authRequired } from '../../middleware/auth';
import { adminOnly } from '../../middleware/admin';
import { validate } from '../../middleware/validateRequest';
import * as controller from './announcement.controller';
import {
  createAnnouncementSchema,
  announcementIdParamSchema,
  updateAnnouncementSchema,
} from './announcement.validation';

const router = Router();

/**
 * Admin-only CRUD for the site-wide announcements.
 *
 * The storefront never calls these — it reads the ACTIVE list from
 * `/api/public/announcements`.
 */
router.use(authRequired, adminOnly);

router.get('/', controller.listAnnouncementsHandler);
router.post(
  '/',
  validate(createAnnouncementSchema),
  controller.createAnnouncementHandler
);
router.put(
  '/:id',
  validate(announcementIdParamSchema, 'params'),
  validate(updateAnnouncementSchema),
  controller.updateAnnouncementHandler
);
router.delete(
  '/:id',
  validate(announcementIdParamSchema, 'params'),
  controller.deleteAnnouncementHandler
);

export default router;
