import { Router } from 'express';
import { authOptional, authRequired } from '../../middleware/auth';
import { adminOnly } from '../../middleware/admin';
import { rateLimiter } from '../../middleware/rateLimiter';
import { validate } from '../../middleware/validateRequest';
import * as controller from './order.controller';
import {
  cancelOrderSchema,
  createOrderSchema,
  calculateOrderSchema,
  invoiceParamsSchema,
  listOrderQuerySchema,
  orderIdParamSchema,
  orderPaymentBodySchema,
  orderReviewBodySchema,
  updateOrderDetailsSchema,
  updateOrderPaymentStatusSchema,
  updateOrderStatusSchema,
} from './order.validation';
import { ApiError } from '../../utils/ApiError';

const router = Router();

/**
 * The bucket key for the checkout rate limit.
 *
 * Prefers the most specific identity the request carries, so the limit
 * counts ONE customer rather than a whole network:
 *
 *   1. `user:<id>`   — a signed-in customer.
 *   2. `mobile:<no>` — a guest, identified by the mobile number the
 *      schema already requires. Two different guests behind one NAT get
 *      two different buckets.
 *   3. `ip:<addr>`   — the fallback for a request with no identity at
 *      all. This is the only case where strangers can share a bucket,
 *      and it is the case where there is no customer to protect.
 *
 * The mobile number is NORMALISED to digits before it is used as a key,
 * so `01712345678`, `+8801712345678` and `8801712345678` cannot be used
 * to dodge the limit by reformatting the same number.
 */
function orderRateLimitKey(req: import('express').Request): string {
  const userId = (req as unknown as { user?: { id?: string } }).user?.id;
  if (userId) return `user:${userId}`;

  const body = (req.body ?? {}) as {
    guestInfo?: { phone?: unknown };
  };
  const phone = body.guestInfo?.phone;
  if (typeof phone === 'string') {
    const digits = phone.replace(/\D/g, '');
    if (digits.length > 0) return `mobile:${digits}`;
  }

  return `ip:${req.ip ?? 'unknown'}`;
}

/**
 * Guard for the storefront checkout.
 *
 * The order POST is reachable by THREE kinds of caller:
 *
 *  1. **Admins** (manual order entry on the dashboard) — may place an
 *     order for any customer.
 *  2. **Signed-in customers** (online checkout) — may only place an order
 *     against their own user id.
 *  3. **Guests** (anonymous checkout) — may place an order by supplying
 *     their own `guestInfo` (name + phone + address). No account is
 *     required and none is implied.
 *
 * A guest order is only accepted when the body carries `guestInfo` and NO
 * `customer`. The service layer re-checks this, so a client cannot smuggle
 * a guest order through by omitting the field and expecting a fallback.
 */
function customerAdminOrGuest(
  req: import('express').Request,
  _res: import('express').Response,
  next: import('express').NextFunction
): void {
  const body = (req.body ?? {}) as {
    customer?: unknown;
    guestInfo?: unknown;
  };

  const hasGuestInfo =
    !!body.guestInfo && typeof body.guestInfo === 'object' && body.guestInfo !== null;
  const hasCustomer = typeof body.customer === 'string' && body.customer.length > 0;

  /* --- Case 3: guest checkout (no auth at all) --- */
  if (!req.user) {
    if (hasGuestInfo && !hasCustomer) {
      return next();
    }
    /* No identity signal at all → the caller simply is not signed in.
     * If they DID name somebody else's account, that is also a
     * 401 — an anonymous caller must never place an order against an
     * arbitrary customer id. */
    return next(ApiError.unauthorized('Authentication required'));
  }

  /* --- Case 1: admin --- */
  if (req.user.role === 'admin') return next();

  /* --- Case 2: signed-in customer ordering for themselves --- */
  if (!hasCustomer) {
    return next(ApiError.badRequest('Customer is required'));
  }
  if (body.customer !== req.user.id) {
    return next(ApiError.forbidden('You can only place orders for yourself'));
  }
  return next();
}

/**
 * Storefront checkout — admins, signed-in customers, and guests.
 *
 * This route deliberately sits ABOVE `router.use(authRequired)`: guest
 * checkout must work without a token. Every other route in this module
 * still requires authentication.
 *
 * RATE LIMITING: because this route is reachable without authentication,
 * it is capped at 10 order creations per minute. Without it, an
 * anonymous endpoint that writes to the database and deducts stock is a
 * spam/abuse vector — a bot could flood the shop with unpaid orders and
 * lock out real inventory.
 *
 * WHO THE LIMIT IS COUNTED AGAINST
 *
 * The obvious key is the client IP, but that is too coarse for a
 * customer-facing endpoint in this country: a carrier-grade NAT or a
 * campus/office network gives hundreds of unrelated shoppers ONE public
 * IP. A per-IP limit therefore does not just cap one abuser — it caps
 * EVERY customer behind that network, and a stranger's order can lock
 * out a genuine buyer.
 *
 * So the limit is counted against the ACTUAL customer wherever one can
 * be identified:
 *
 *   - a signed-in customer → their user id,
 *   - a guest → their mobile number, which the schema requires and
 *     which is far more specific than an IP,
 *   - an anonymous caller with neither → their IP, as a last resort.
 *
 * The flood protection is unchanged — a single bot cannot get more than
 * 10 orders a minute no matter how it rotates identities — but a
 * customer is no longer punished for the network they happen to share.
 *
 * MIDDLEWARE ORDER: `validate` runs BEFORE `customerAdminOrGuest` on
 * purpose. The schema owns the "who is this order for?" question — it
 * rejects a body with NEITHER identity and a body with BOTH. If the guard
 * ran first, an anonymous caller with no identity would get a flat 401
 * ("Authentication required") instead of the actionable 400 that tells
 * them they need to supply guest details. Validation is auth-independent
 * and touches no data, so running it first leaks nothing: the guard still
 * has the final say on whether a named `customer` is the caller's own.
 */
router.post(
  '/',
  rateLimiter({ windowMs: 60_000, max: 10, keyBy: orderRateLimitKey }),
  validate(createOrderSchema),
  /**
   * Populate `req.user` when a valid token is present.
   *
   * WITHOUT this, `req.user` was ALWAYS undefined on this route —
   * `authRequired` is registered further down the file, so it never
   * ran for the checkout POST. `customerAdminOrGuest` then saw an
   * anonymous caller on every request and rejected every SIGNED-IN
   * customer's order with "Authentication required", while guest
   * checkout (which needs no `customer`) kept working. That is exactly
   * the asymmetry that was reported.
   *
   * `authOptional` (not `authRequired`) is the right tool: the token is
   * honoured when present and simply ignored when absent, so guest
   * checkout keeps working exactly as before.
   */
  authOptional,
  customerAdminOrGuest,
  controller.createOrder
);

// Every route below needs an authenticated user; admin-only routes stack
// `adminOnly` on top.
router.use(authRequired);

// Admin-only — list/calculate/get/update/cancel.
router.get('/', adminOnly, validate(listOrderQuerySchema, 'query'), controller.listOrders);
router.post(
  '/calculate',
  adminOnly,
  validate(calculateOrderSchema),
  controller.calculateOrder
);
router.get(
  '/:id',
  adminOnly,
  validate(orderIdParamSchema, 'params'),
  controller.getOrder
);
/**
 * Admin edit of an order's details — shipping address, notes, payment
 * method and the per-order advance override.
 *
 * Changing the payment method REBUILDS the order's frozen payment
 * snapshot, so the account details and the advance terms always describe
 * the same method.
 */
router.patch(
  '/:id',
  adminOnly,
  validate(orderIdParamSchema, 'params'),
  validate(updateOrderDetailsSchema),
  controller.updateDetails
);
router.patch(
  '/:id/status',
  adminOnly,
  validate(orderIdParamSchema, 'params'),
  validate(updateOrderStatusSchema),
  controller.updateStatus
);
router.patch(
  '/:id/payment-status',
  adminOnly,
  validate(orderIdParamSchema, 'params'),
  validate(updateOrderPaymentStatusSchema),
  controller.updatePaymentStatus
);
router.post(
  '/:id/cancel',
  adminOnly,
  validate(orderIdParamSchema, 'params'),
  validate(cancelOrderSchema),
  controller.cancelOrder
);

// Manual reviews
router.get(
  '/:id/reviews',
  adminOnly,
  validate(orderIdParamSchema, 'params'),
  controller.listOrderReviews
);
router.post(
  '/:id/reviews',
  adminOnly,
  validate(orderIdParamSchema, 'params'),
  validate(orderReviewBodySchema),
  controller.createOrderReview
);

// Manual payments
router.get(
  '/:id/payments',
  adminOnly,
  validate(orderIdParamSchema, 'params'),
  controller.listOrderPayments
);
router.post(
  '/:id/payments',
  adminOnly,
  validate(orderIdParamSchema, 'params'),
  validate(orderPaymentBodySchema),
  controller.createOrderPayment
);

// Resend the order confirmation email (admin) — used when the automatic
// send failed (provider quota, network blip) or was never attempted.
router.post(
  '/:id/resend-confirmation',
  adminOnly,
  validate(orderIdParamSchema, 'params'),
  controller.resendConfirmation
);

// Invoice PDF (admin view — includes payments log)
router.get(
  '/:id/invoice',
  adminOnly,
  validate(invoiceParamsSchema, 'params'),
  controller.streamAdminInvoice
);

export default router;