import mongoose, { Schema, type Model } from 'mongoose';
import type { IReview, ReviewDoc } from './review.interface';

const ReviewSchema = new Schema<ReviewDoc>(
  {
    /**
     * Which KIND of review this is.
     *
     *   - 'product' — a customer reviewing a specific product they bought.
     *     Tied to an ORDER ITEM (`order` + `product` + `size`), carries a
     *     rating, and feeds the product's average rating.
     *   - 'global'  — a customer reviewing the SHOP as a whole. Used by
     *     buyers who ordered over Facebook/WhatsApp and therefore have no
     *     order to hang the review off. Carries photos and is shown in the
     *     landing-page gallery. It has NO product and NO order.
     *
     * A discriminator rather than two collections: both kinds share the
     * same moderation pipeline, the same admin table and the same approve
     * / reject / delete endpoints.
     */
    kind: {
      type: String,
      enum: ['product', 'global'],
      default: 'product',
      index: true,
    },
    /**
     * The reviewed product. NULLABLE — a global review has no product.
     */
    product: { type: Schema.Types.ObjectId, ref: 'Product', required: false, index: true },
    /**
     * The order the review was written against. Present only on 'product'
     * reviews — it is what proves the customer actually bought the item,
     * and it scopes the one-review-per-item rule.
     */
    order: { type: Schema.Types.ObjectId, ref: 'Order', required: false, index: true },
    /**
     * The bottle size the review is about. A product review is per
     * (product, size) — buying 10ml and 30ml of the same fragrance earns
     * two separate reviews, because the shopper is rating two different
     * things.
     */
    size: {
      type: String,
      enum: ['3ml', '5ml', '10ml', '15ml', '30ml'],
      required: false,
    },
    /**
     * The customer who wrote the review.
     *
     * OPTIONAL. A GLOBAL review is often an admin pasting a Facebook or
     * WhatsApp testimonial from someone who never signed in — there may
     * simply be no customer to attach. Such a review publishes as
     * "Verified Customer".
     *
     * A PRODUCT review always has one (it comes from the order).
     */
    customer: { type: Schema.Types.ObjectId, ref: 'User', required: false, index: true },
    rating: { type: Number, required: true, min: 1, max: 5 },
    /**
     * OPTIONAL for a global review — a photo-only testimonial needs no
     * headline. Required (min 2) for a product review.
     */
    title: { type: String, required: false, trim: true, maxlength: 200 },
    /**
     * OPTIONAL for a global review, as long as there is at least one
     * photo. Required (min 2) for a product review.
     */
    comment: { type: String, required: false, trim: true, maxlength: 4000 },
    images: {
      type: [
        {
          url: { type: String, default: '' },
          fileId: { type: String, default: '' },
        },
      ],
      default: [],
    },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
      index: true,
    },
    isActive: { type: Boolean, default: true, index: true },
    /**
     * The server-computed uniqueness key. See the long note below.
     *
     * It is declared here (and NOT in the `pre('validate')` hook) so
     * Mongoose actually persists it — an undeclared path is stripped on
     * create, which would silently defeat the unique index.
     */
    dedupeKey: { type: String, required: true, unique: true },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret: Record<string, unknown>) => {
        ret.id = (ret._id as { toString(): string } | undefined)?.toString();
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
    toObject: {
      transform: (_doc, ret: Record<string, unknown>) => {
        ret.id = (ret._id as { toString(): string } | undefined)?.toString();
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

/**
 * THE UNIQUENESS RULE LIVES HERE, IN ONE STRING.
 *
 * The old index was `{ product: 1, customer: 1 }` — one review per
 * product per customer, EVER. That is wrong for the current rules:
 *
 *   - A customer who buys the same fragrance again in a later order must
 *     be able to review it again. The old index forbids that forever.
 *   - A customer who buys 10ml AND 30ml of the same fragrance should be
 *     able to review each size separately. The old index forbids it.
 *
 * MongoDB cannot express the new rule with a partial index: a
 * `partialFilterExpression` of `{kind:'product'}` is REJECTED on an index
 * keyed `{order,product,size}`, because the filter has to be implied by
 * the key and `kind` is not part of it.
 *
 * So the rule is computed server-side into a flat string and enforced by
 * one plain unique index:
 *
 *   - product review → `p:<orderId>:<productId>:<size>`
 *     (the ORDER is in the key, so the same product in two orders is two
 *     reviews; the SIZE is in the key, so two sizes are two reviews;
 *     and the quantity is absent, so 2 bottles = 1 review.)
 *   - global review  → `g:<customerId>`
 *     (one per customer.) A customerless global review — an admin
 *     recording a WhatsApp testimonial from someone with no account —
 *     gets `g:anon:<uuid>` instead, so it does not collide with any
 *     other customerless review.
 *
 * The key is always computed by the server — a client-supplied
 * `dedupeKey` is never trusted.
 *
 * The index itself is declared by the field (`dedupeKey: { unique: true }`
 * above); declaring it again here only produced a "Duplicate schema index"
 * warning from Mongoose.
 */

/**
 * Safety net: zod validates at the request boundary, but enforce the
 * per-kind shape here too so direct DB writes (scripts, the admin API)
 * cannot produce a review that is neither a valid product review nor a
 * valid global one.
 */
ReviewSchema.pre('validate', function (next) {
  const kind = this.kind === 'global' ? 'global' : 'product';

  if (kind === 'product') {
    if (!this.product || !this.order || !this.size) {
      return next(
        new Error('A product review requires product, order and size')
      );
    }
    if (!this.customer) {
      return next(new Error('A product review requires a customer'));
    }
  } else if (this.product || this.order || this.size) {
    return next(
      new Error('A global review cannot reference a product, order or size')
    );
  }

  /**
   * A GLOBAL review must carry SOMETHING to show: a comment, a photo, or
   * both. An empty card is not a review.
   *
   * ⚠️ This hook does NOT run on `findOneAndUpdate` — `runValidators: true`
   * only runs the per-path validators, not document middleware. The
   * update path therefore has its own guard in the service.
   */
  if (kind === 'global') {
    const comment = String(this.comment ?? '').trim();
    const images = (this.images ?? []) as { url?: string; fileId?: string }[];
    const hasImage = images.some((i) => i && (i.url || i.fileId));
    if (!comment && !hasImage) {
      return next(new Error('Add a comment, a photo, or both'));
    }
  }

  if (!this.dedupeKey) {
    return next(new Error('Review requires a dedupeKey'));
  }

  return next();
});

export const Review: Model<ReviewDoc> =
  (mongoose.models.Review as Model<ReviewDoc>) ||
  mongoose.model<ReviewDoc>('Review', ReviewSchema);
