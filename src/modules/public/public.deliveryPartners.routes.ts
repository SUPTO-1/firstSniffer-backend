import { Router } from 'express';
import { listDeliveryPartners } from '../deliveryPartner/deliveryPartner.service';
import { sendResponse } from '../../utils/sendResponse';
import { asyncHandler } from '../../utils/asyncHandler';

const router = Router();

/**
 * GET /api/public/delivery-partners
 *
 * Public, unauthenticated — the checkout needs the list of couriers
 * before the customer signs in.
 *
 * The list is STATIC (it lives in the code), so there is no seeding
 * step and no active/inactive filter here. An unknown id sent with an
 * order is rejected by the resolution path, so a customer cannot
 * select a courier the store does not use.
 */
router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const data = listDeliveryPartners();
    return sendResponse(res, { message: 'Delivery partners fetched', data });
  })
);

export default router;
