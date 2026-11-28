import { z } from 'zod';
import {
  idParamSchema,
  masterListQuerySchema,
  objectId,
  productSizeEnum,
  reviewStatusEnum,
} from '../_shared/validation';

/** Which kind of review is being created. */
export const reviewKindEnum = z.enum(['product', 'global']);

export const listReviewQuerySchema = masterListQuerySchema.extend({
  kind: reviewKindEnum.optional(),
  status: reviewStatusEnum.optional(),
  rating: z.coerce.number().int().min(1).max(5).optional(),
  product: objectId.optional(),
  customer: objectId.optional(),
  isActive: z.enum(['true', 'false']).optional(),
});

export const reviewIdParamSchema = idParamSchema;

/**
 * The image shape shared by every review that accepts images.
 *
 * `.strict()` — an unknown key (such as the `alt` the frontend's
 * MultiImageUploader attaches) is REJECTED, not ignored.
 */
const reviewImageSchema = z
  .object({
    url: z.string().trim().default(''),
    fileId: z.string().trim().default(''),
  })
  .strict();

/** The body fields every review carries, whichever kind it is. */
const reviewCoreBody = {
  rating: z.coerce.number().int().min(1).max(5),
  title: z.string().trim().min(2).max(200),
  comment: z.string().trim().min(2).max(4000),
};

/**
 * A CUSTOMER's product review.
 *
 *   - `order` and `product` and `size` identify the order ITEM being
 *     reviewed. The backend checks the order really belongs to the
 *     customer and really contains that line.
 *   - NO `customer` — it comes from the auth token, never the body.
 *   - NO `status` — a customer's review always starts as pending.
 *   - NO `images` — product reviews are text-only by design.
 */
export const createProductReviewSchema = z
  .object({
    order: objectId,
    product: objectId,
    size: productSizeEnum,
    ...reviewCoreBody,
  })
  .strict();

/**
 * The ADMIN's create body — a superset, because an admin may write a
 * review on a customer's behalf and publish it immediately.
 *
 * This is the ONLY way a GLOBAL review is created. A customer cannot
 * write one: the Facebook/WhatsApp buyer never signed in to the
 * storefront, so the admin records the review for them.
 *
 * `customer` is OPTIONAL. A product review takes its customer from the
 * ORDER it names — the order already knows who it belongs to, so asking
 * the admin for an id would be asking them to type something they cannot
 * check. A global review has no order, so it does need one.
 */
export const createReviewSchema = z
  .object({
    kind: reviewKindEnum.optional(),
    product: objectId.optional(),
    order: objectId.optional(),
    size: productSizeEnum.optional(),
    customer: objectId.optional(),
    ...reviewCoreBody,
    images: z.array(reviewImageSchema).max(6).optional(),
    status: reviewStatusEnum.optional(),
  })
  .strict();

export const updateReviewSchema = z
  .object({
    kind: reviewKindEnum.optional(),
    product: objectId.optional(),
    order: objectId.optional(),
    size: productSizeEnum.optional(),
    rating: z.coerce.number().int().min(1).max(5).optional(),
    title: z.string().trim().min(2).max(200).optional(),
    comment: z.string().trim().min(2).max(4000).optional(),
    images: z.array(reviewImageSchema).max(6).optional(),
    status: reviewStatusEnum.optional(),
    isActive: z.boolean().optional(),
  })
  .strict();

export const reviewStatusSchema = z
  .object({ status: reviewStatusEnum })
  .strict();
