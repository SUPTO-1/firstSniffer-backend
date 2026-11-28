import type { Request, Response } from 'express';
import * as service from './review.service';
import { Order } from '../order/order.model';
import { ApiError } from '../../utils/ApiError';
import { sendResponse } from '../../utils/sendResponse';
import { asyncHandler } from '../../utils/asyncHandler';

/**
 * A customer's PRODUCT review.
 *
 * POST /api/reviews/product
 *
 * The customer can only review an item they actually bought: the order
 * must be theirs, it must have been DELIVERED, and it must contain the
 * (product, size) line being reviewed. The one-review-per-order-item
 * rule is enforced by the `dedupeKey` unique index, but it is checked
 * here first so the shopper gets a readable message instead of a 409
 * from the database.
 */
export const createProductReview = asyncHandler(
  async (req: Request, res: Response) => {
    const customerId = String(req.user?.id ?? '');
    if (!customerId) throw ApiError.unauthorized('Authentication required');

    const { order: orderId, product, size } = req.body as {
      order: string;
      product: string;
      size: string;
    };

    const order = await Order.findById(orderId).lean().exec();
    if (!order) throw ApiError.notFound('Order not found');

    /* The order must belong to the signed-in customer. */
    if (String(order.customer ?? '') !== customerId) {
      throw ApiError.forbidden('You can only review your own orders');
    }

    /* Only a delivered order is reviewable. */
    if (
      !(service.REVIEWABLE_ORDER_STATUSES as readonly string[]).includes(
        order.orderStatus
      )
    ) {
      throw ApiError.badRequest(
        'You can review an item once your order has been delivered'
      );
    }

    /* The order must actually contain that (product, size) line. */
    const hasLine = (order.items ?? []).some(
      (it) =>
        String(it.product) === product && it.size === size
    );
    if (!hasLine) {
      throw ApiError.badRequest(
        'That item is not part of this order'
      );
    }

    /* Friendly duplicate check — the unique index is the real backstop. */
    const dedupeKey = service.buildProductReviewDedupeKey(
      orderId,
      product,
      size
    );
    const existing = await service
      .findReviewByDedupeKey(dedupeKey)
      .exec();
    if (existing) {
      throw ApiError.badRequest(
        'You have already reviewed this item from this order'
      );
    }

    const data = await service.createReview({
      kind: 'product',
      product,
      order: orderId,
      size,
      customer: customerId,
      rating: req.body.rating,
      title: req.body.title,
      comment: req.body.comment,
      /* A customer's review always starts as pending, whatever the body
         says — moderation is the admin's call. */
      status: 'pending',
    });

    return sendResponse(res, {
      statusCode: 201,
      message: 'Review submitted for approval',
      data,
    });
  }
);
