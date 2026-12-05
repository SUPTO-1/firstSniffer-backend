import { Router } from 'express';
import {
  listActiveAdvanceOptions,
  ensureDefaultAdvanceOptions,
} from '../advanceOption/advanceOption.service';
import { sendResponse } from '../../utils/sendResponse';
import { asyncHandler } from '../../utils/asyncHandler';

const router = Router();

/**
 * GET /api/public/advance-options
 *
 * Public, unauthenticated — the checkout needs the list of advance
 * options (name, percentage, description) before the customer signs in.
 *
 * ONLY ACTIVE OPTIONS ARE RETURNED. An inactive option is invisible
 * here AND rejected by the payment path, so a customer cannot select
 * one by sending its id directly.
 */
router.get(
  '/',
  asyncHandler(async (_req, res) => {
    await ensureDefaultAdvanceOptions();
    const data = await listActiveAdvanceOptions();
    return sendResponse(res, { message: 'Advance options fetched', data });
  })
);

export default router;
