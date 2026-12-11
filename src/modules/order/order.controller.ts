import type { Request, Response } from 'express';
import * as service from './order.service';
import { streamInvoice } from './invoice.service';
import { sendResponse } from '../../utils/sendResponse';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/ApiError';
import { sendOrderConfirmationEmail } from '../email/orderConfirmation.service';
import { resendOrderConfirmationEmail } from '../email/orderConfirmation.service';
import { sendAdminNewOrderEmail } from '../email/adminNewOrder.service';
import { dispatchOrderStatusEmail } from '../email/orderStatus.service';

export const listOrders = asyncHandler(async (req: Request, res: Response) => {
  const data = await service.listOrders(req.query as Record<string, unknown>);
  return sendResponse(res, { message: 'Orders fetched', data });
});

export const getOrder = asyncHandler(async (req: Request, res: Response) => {
  const data = await service.getOrderById(req.params.id);
  return sendResponse(res, { message: 'Order fetched', data });
});

export const calculateOrder = asyncHandler(async (req: Request, res: Response) => {
  const data = await service.calculateOrder(req.body);
  return sendResponse(res, { message: 'Order preview calculated', data });
});

export const createOrder = asyncHandler(async (req: Request, res: Response) => {
  /**
   * The authenticated actor, or an EMPTY STRING for a guest checkout.
   *
   * An empty string is meaningful: the service uses it to decide whether
   * to stamp `createdBy` at all. A guest order must have NO actor — we
   * never borrow an admin id to fill the field, because `createdBy`
   * answers "which staff member placed this order" and the honest answer
   * for a guest is "nobody".
   */
  const actorId = (req as unknown as { user?: { id?: string } }).user?.id ?? '';
  /* Idempotency: a client-supplied `Idempotency-Key` header makes the
   * create-order call safe to retry. A retried request with the same key
   * returns the ORIGINAL order instead of creating a second one and
   * deducting stock a second time. Mobile clients retry on flaky
   * networks, so this is the most likely double-deduction path. */
  const headerKey = req.headers['idempotency-key'];
  const idempotencyKey =
    (typeof headerKey === 'string' ? headerKey : undefined) ??
    (req.body as { idempotencyKey?: string } | undefined)?.idempotencyKey ??
    null;
  const data = await service.createOrder(
    { ...req.body, idempotencyKey },
    actorId
  );

  /**
   * Send the order confirmation email.
   *
   * This is deliberately HERE, in the controller, and AFTER
   * `service.createOrder` returned successfully:
   *
   *   - The service's try/catch is what restores the deducted stock if
   *     anything goes wrong. Reaching this line means the order is
   *     committed, so no email is attempted for an order that was rolled
   *     back.
   *   - The email is FIRE-AND-FORGET. The response does not wait for the
   *     provider, and a provider outage cannot turn a successful order
   *     into a 500. `sendOrderConfirmationEmail` swallows its own errors
   *     and never throws.
   *
   * The service itself skips `manual` (admin-created) orders, orders
   * with no recipient email, and orders whose email was already sent.
   */
  void sendOrderConfirmationEmail(data.id).catch(() => {
    // Already logged inside the helper — nothing to do here.
  });

  /**
   * Notify the STORE that a new order has come in.
   *
   * The customer gets a confirmation; the shop owner got nothing, so a
   * new order only surfaced when the owner happened to open the
   * dashboard. This is the shop's alarm bell.
   *
   * Same rules as the confirmation: it runs AFTER the order is
   * committed, and it is FIRE-AND-FORGET. A provider outage can never
   * turn a successful order into a 500, and the helper swallows its own
   * errors.
   */
  void sendAdminNewOrderEmail(data.id).catch(() => {
    // Already logged inside the helper — nothing to do here.
  });

  return sendResponse(res, { statusCode: 201, message: 'Order created', data });
});

export const resendConfirmation = asyncHandler(
  async (req: Request, res: Response) => {
    /**
     * Admin-triggered resend of the order confirmation email.
     *
     * The automatic send releases its claim when the provider rejects the
     * message, so a failed confirmation can always be retried. This
     * endpoint exposes that retry to the dashboard.
     */
    const result = await resendOrderConfirmationEmail(req.params.id);
    if (!result.sent && result.reason === 'no-recipient') {
      /**
       * The reason travels in the error body as a structured entry so
       * the dashboard can react to "there is no address" specifically,
       * rather than matching on the message text (which is exactly the
       * kind of coupling that breaks when a message is reworded).
       *
       * The admin dashboard shows the address this order will be sent to
       * using the SAME rule the backend uses to resolve it — a guest
       * order is addressed by its `guestInfo` snapshot, never by a
       * linked account's address — so this case means the order really
       * has no address at all.
       */
      throw ApiError.badRequest(
        'This order has no email address to send a confirmation to',
        [{ reason: 'no-recipient' }]
      );
    }
    return sendResponse(res, {
      message: result.sent
        ? 'Confirmation email sent'
        : 'Confirmation email could not be sent',
      data: result,
    });
  }
);

export const updateStatus = asyncHandler(async (req: Request, res: Response) => {
  const actorId = (req as unknown as { user?: { id?: string } }).user?.id ?? '';
  const data = await service.updateOrderStatus(
    req.params.id,
    req.body.orderStatus,
    actorId,
    req.body.reason
  );

  /**
   * Notify the customer about a dispatch or a cancellation.
   *
   * FIRE-AND-FORGET, for the same reasons the confirmation email is:
   * the transition is already committed, so an email failure can never
   * undo it, and the admin's response must not wait for the provider.
   *
   * The email is chosen from the status the order ENDED UP in
   * (`data.orderStatus`), not the requested one — so a transition that
   * was rejected by the validation sends nothing at all.
   */
  void dispatchOrderStatusEmail(data.id, data.orderStatus, {
    reason: req.body.reason,
  }).catch(() => {
    // Already logged inside the helper — nothing to do here.
  });

  return sendResponse(res, { message: 'Order status updated', data });
});

export const updatePaymentStatus = asyncHandler(
  async (req: Request, res: Response) => {
    const data = await service.updatePaymentStatus(
      req.params.id,
      req.body.paymentStatus
    );
    return sendResponse(res, { message: 'Payment status updated', data });
  }
);

export const cancelOrder = asyncHandler(async (req: Request, res: Response) => {
  const actorId = (req as unknown as { user?: { id?: string } }).user?.id ?? '';
  const data = await service.cancelOrder(
    req.params.id,
    actorId,
    req.body.reason
  );

  /**
   * The cancellation notice.
   *
   * `service.cancelOrder` funnels into `updateOrderStatus`, so the
   * status IS `cancelled` here. The email service's atomic claim
   * guarantees that even if this handler and `updateStatus` were both
   * reached for the same order, only ONE cancellation notice goes out.
   */
  void dispatchOrderStatusEmail(data.id, data.orderStatus, {
    reason: req.body.reason,
  }).catch(() => {
    // Already logged inside the helper — nothing to do here.
  });

  return sendResponse(res, { message: 'Order cancelled', data });
});

export const updateDetails = asyncHandler(async (req: Request, res: Response) => {
  const data = await service.updateOrderDetails(req.params.id, req.body);
  return sendResponse(res, { message: 'Order updated', data });
});

/* ----- Manual reviews ----- */
export const listOrderReviews = asyncHandler(
  async (req: Request, res: Response) => {
    const data = await service.listOrderReviews(req.params.id);
    return sendResponse(res, { message: 'Reviews fetched', data });
  }
);

export const createOrderReview = asyncHandler(
  async (req: Request, res: Response) => {
    const actorId =
      (req as unknown as { user?: { id?: string } }).user?.id ?? '';
    const data = await service.createOrderReview(
      req.params.id,
      req.body,
      actorId
    );
    return sendResponse(res, {
      statusCode: 201,
      message: 'Review added',
      data,
    });
  }
);

/* ----- Manual payments ----- */
export const listOrderPayments = asyncHandler(
  async (req: Request, res: Response) => {
    const data = await service.listOrderPayments(req.params.id);
    return sendResponse(res, { message: 'Payments fetched', data });
  }
);

export const createOrderPayment = asyncHandler(
  async (req: Request, res: Response) => {
    const actorId =
      (req as unknown as { user?: { id?: string } }).user?.id ?? '';
    const data = await service.recordOrderPayment(
      req.params.id,
      req.body,
      actorId
    );
    return sendResponse(res, {
      statusCode: 201,
      message: 'Payment recorded',
      data,
    });
  }
);

/* ----- Invoice (admin) ----- */
export const streamAdminInvoice = asyncHandler(
  async (req: Request, res: Response) => {
    const order = await service.getOrderDocById(req.params.id);
    const payments = await service.listOrderPaymentsForOrderDoc(
      String(order._id)
    );
    await streamInvoice(
      res,
      // The `OrderDoc` from getOrderDocById has populated customer +
      // paymentMethod; streamInvoice accepts the populated shape.
      order as unknown as Parameters<typeof streamInvoice>[1],
      { includePaymentsLog: true, payments }
    );
  }
);