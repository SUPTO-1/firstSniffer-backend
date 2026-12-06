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

/**
 * A CUSTOMER's product review — UNCHANGED, text-only.
 *
 *   - `order` and `product` and `size` identify the order ITEM being
 *     reviewed. The backend checks the order really belongs to the
 *     customer and really contains that line.
 *   - NO `customer` — it comes from the auth token, never the body.
 *   - NO `status` — a customer's review always starts as pending.
 *   - NO `images` — product reviews are text-only by design.
 *
 * ⚠️ This schema is written OUT in full rather than sharing a "core
 * body" with the admin schema. The admin schema loosens `title` and
 * `comment` (a global review may be photo-only), and a shared core body
 * would loosen the customer path too.
 */
export const createProductReviewSchema = z
  .object({
    order: objectId,
    product: objectId,
    size: productSizeEnum,
    rating: z.coerce.number().int().min(1).max(5),
    title: z.string().trim().min(2).max(200),
    comment: z.string().trim().min(2).max(4000),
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
 * check. A global review has no order, so the customer is optional
 * there too: a WhatsApp buyer may have no account at all, in which case
 * the review publishes as "Verified Customer".
 *
 * The per-kind rules live in the `superRefine` below, so a rejection
 * reads as one clear sentence instead of a wall of field errors.
 */
export const createReviewSchema = z
  .object({
    kind: reviewKindEnum.optional(),
    product: objectId.optional(),
    order: objectId.optional(),
    size: productSizeEnum.optional(),
    customer: objectId.optional(),
    rating: z.coerce.number().int().min(1).max(5),
    /** Optional for a global review; required for a product review. */
    title: z.string().trim().max(200).optional(),
    /** Optional for a global review; required for a product review. */
    comment: z.string().trim().max(4000).optional(),
    images: z.array(reviewImageSchema).max(6).optional(),
    status: reviewStatusEnum.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const kind = val.kind ?? 'product';

    if (kind === 'product') {
      if (!val.product || !val.order || !val.size) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'A product review needs a product, an order and a size',
          path: [],
        });
      }
      if (!val.title || val.title.trim().length < 2) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'A headline is required',
          path: ['title'],
        });
      }
      if (!val.comment || val.comment.trim().length < 2) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'A comment is required',
          path: ['comment'],
        });
      }
      return;
    }

    /* A GLOBAL review: at least one of a comment or a photo. */
    const hasComment = !!val.comment && val.comment.trim().length > 0;
    const hasImage =
      !!val.images && val.images.some((i) => i.url.length > 0 || i.fileId.length > 0);
    if (!hasComment && !hasImage) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Add a comment, a photo, or both',
        path: [],
      });
    }
  });

/**
 * The ADMIN's update body.
 *
 * `customer` is accepted so an admin can attach a customer to a
 * customerless global review. The schema is `.strict()`, so without the
 * key the admin API could not send it at all.
 *
 * ⚠️ `objectId` is a 24-hex regex — `null` and `''` are both rejected.
 * The admin API therefore OMITS the key rather than sending a blank.
 *
 * The "comment OR photo" rule is only checked against the BODY here — a
 * partial update that clears the comment while the photos stay is
 * perfectly valid. The service checks the MERGED document.
 */
export const updateReviewSchema = z
  .object({
    kind: reviewKindEnum.optional(),
    product: objectId.optional(),
    order: objectId.optional(),
    size: productSizeEnum.optional(),
    customer: objectId.optional(),
    rating: z.coerce.number().int().min(1).max(5).optional(),
    title: z.string().trim().max(200).optional(),
    comment: z.string().trim().max(4000).optional(),
    images: z.array(reviewImageSchema).max(6).optional(),
    status: reviewStatusEnum.optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const hasComment = !!val.comment && val.comment.trim().length > 0;
    const hasImage =
      !!val.images && val.images.some((i) => i.url.length > 0 || i.fileId.length > 0);
    if (val.kind === 'global' && !hasComment && !hasImage) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Add a comment, a photo, or both',
        path: [],
      });
    }
  });

export const reviewStatusSchema = z
  .object({ status: reviewStatusEnum })
  .strict();
