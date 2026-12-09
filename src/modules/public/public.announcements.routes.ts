import { Router } from 'express';
import { listActiveAnnouncements } from '../announcement/announcement.service';
import { sendResponse } from '../../utils/sendResponse';
import { asyncHandler } from '../../utils/asyncHandler';

const router = Router();

/**
 * GET /api/public/announcements
 *
 * Public, unauthenticated — the announcement bar shows before anybody
 * signs in.
 *
 * ONLY ACTIVE ANNOUNCEMENTS ARE RETURNED. An inactive announcement is
 * invisible here, so the admin's drafts never leak onto the storefront.
 */
router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const data = await listActiveAnnouncements();
    return sendResponse(res, { message: 'Announcements fetched', data });
  })
);

export default router;
