import { Router } from 'express';
import {
  listActiveShippingOptions,
  ensureDefaultShippingOptions,
} from '../shippingOption/shippingOption.service';
import { sendResponse } from '../../utils/sendResponse';
import { asyncHandler } from '../../utils/asyncHandler';

const router = Router();

/**
 * GET /api/public/shipping-options
 *
 * Public, unauthenticated — the checkout needs the list of delivery
 * options (name, price, description) before the customer signs in.
 *
 * ONLY ACTIVE OPTIONS ARE RETURNED. An inactive option is invisible
 * here AND rejected by the pricing path, so a customer cannot select
 * one by sending its id directly.
 */
router.get(
  '/',
  asyncHandler(async (_req, res) => {
    await ensureDefaultShippingOptions();
    const data = await listActiveShippingOptions();
    return sendResponse(res, { message: 'Shipping options fetched', data });
  })
);

export default router;
