import type { Request, Response } from 'express';
import { Review } from '../review/review.model';
import { Product } from '../product/product.model';
import { User } from '../user/user.model';
import { sendResponse } from '../../utils/sendResponse';
import { asyncHandler } from '../../utils/asyncHandler';

/**
 * GET /api/public/reviews
 *
 * Public storefront review list. Only APPROVED + ACTIVE reviews are served —
 * pending and rejected ones stay admin-only, exactly like the moderation
 * workflow intends.
 *
 * SHAPE: a FLAT ARRAY, not a paged envelope. (The admin `/reviews` endpoint
 * is the paged one.)
 *
 * `?kind=product` (the DEFAULT) returns product reviews, each decorated with
 * the product it belongs to so the storefront can render a review card and
 * link back to the product page without a second request per review.
 *
 * `?kind=global` returns the Facebook/WhatsApp reviews — the ones with
 * photos and no product. They have no product to join against and must not
 * be dropped for "missing product".
 */
export const listPublicReviews = asyncHandler(
  async (req: Request, res: Response) => {
    const q = req.query as Record<string, unknown>;

    // Optional product scoping — used by the product detail page.
    const productId = String(q.product ?? '').trim();

    /**
     * The kind filter. Defaults to `product` so every existing caller keeps
     * working, and so global reviews can never leak into the product-page
     * text carousel.
     */
    const kind = String(q.kind ?? 'product').trim() === 'global' ? 'global' : 'product';

    // A review needs a product to be shown on. Products that are inactive or
    // soft-deleted are excluded so a review never links to a dead page.
    const filter: Record<string, unknown> = {
      status: 'approved',
      isActive: true,
      kind,
    };
    if (productId && kind === 'product') filter.product = productId;

    const rows = await Review.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(200)
      .lean()
      .exec();

    if (rows.length === 0) {
      return sendResponse(res, { message: 'Reviews fetched', data: [] });
    }

    /**
     * Batch-load the products these reviews point at. One query for the
     * whole page instead of one per review. A GLOBAL review has no product,
     * so this join is skipped entirely for that kind.
     */
    const productIds =
      kind === 'product'
        ? [
            ...new Set(
              rows.map((r) => String((r as { product?: unknown }).product ?? ''))
            ),
          ].filter(Boolean)
        : [];

    const products = productIds.length
      ? await Product.find({
          _id: { $in: productIds },
          isActive: true,
          deletedAt: null,
        })
          .select('name slug images brand averageRating')
          .populate('brand', 'name slug logo')
          .lean()
          .exec()
      : [];

    const productById = new Map(
      products.map((p) => {
        const raw = p as unknown as Record<string, unknown>;
        const brand = raw.brand as
          | { id?: string; name?: string; slug?: string }
          | null;
        return [
          String(raw._id ?? ''),
          {
            id: String(raw._id ?? ''),
            name: String(raw.name ?? ''),
            slug: String(raw.slug ?? ''),
            image: String(
              (raw.images as Array<{ url?: string }> | undefined)?.[0]?.url ?? ''
            ),
            brandName: String(brand?.name ?? ''),
            brandSlug: String(brand?.slug ?? ''),
            averageRating: Number(raw.averageRating ?? 0),
          },
        ];
      })
    );

    /**
     * Batch-load the authors' display names. The customer chose to sign in
     * to post the review, so showing their name is legitimate — and a photo
     * gallery full of "Verified Customer" reads as fake.
     */
    const customerIds = [
      ...new Set(rows.map((r) => String((r as { customer?: unknown }).customer ?? ''))),
    ].filter(Boolean);

    const customers = customerIds.length
      ? await User.find({ _id: { $in: customerIds } })
          .select('name')
          .lean()
          .exec()
      : [];

    const nameById = new Map(
      customers.map((c) => {
        const raw = c as unknown as Record<string, unknown>;
        return [String(raw._id ?? ''), String(raw.name ?? '')];
      })
    );

    const data = rows
      .map((r) => {
        const raw = r as unknown as Record<string, unknown>;

        const images = (raw.images as Array<{ url?: string }> | undefined) ?? [];

        /**
         * The author name, with a graceful fallback.
         *
         * The customer's CHOSEN name is shown whenever there is one — a
         * wall of "Verified Customer" reads as fake, and the customer
         * signed in to post the review, so naming them is legitimate.
         * "Verified Customer" is only the fallback for a review with NO
         * customer (an admin recording a WhatsApp testimonial) or one whose
         * customer has no name on file.
         *
         * This applies to BOTH kinds: a product review's customer comes
         * from the order, and a global review's may be attached by the
         * admin or left empty.
         */
        const customerName = nameById.get(String(raw.customer ?? '')) ?? '';
        const author = customerName.trim() || 'Verified Customer';

        const base = {
          id: String(raw._id ?? ''),
          kind,
          rating: Number(raw.rating ?? 0),
          title: String(raw.title ?? ''),
          comment: String(raw.comment ?? ''),
          images: images
            .map((i) => ({ url: String(i?.url ?? '') }))
            .filter((i) => i.url.length > 0),
          /**
           * The reviewer is a customer, not a public identity. We expose a
           * display name only — no id, no email.
           */
          author,
          verified: true,
          date: raw.createdAt
            ? new Date(raw.createdAt as Date).toISOString()
            : '',
        };

        if (kind === 'global') {
          /**
           * A global review has no product — no join, no orphan-drop.
           *
           * But it must have a PHOTO: that is what the landing-page card
           * shows. A legacy or hand-edited row without one would render as
           * an empty card, so it is dropped here as well as at write time.
           */
          if (base.images.length === 0) return null;

          return base;
        }

        const product = productById.get(String(raw.product ?? ''));
        // A review whose product is gone is dropped rather than shown as an
        // orphan card.
        if (!product) return null;

        return { ...base, product };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);

    return sendResponse(res, { message: 'Reviews fetched', data });
  }
);
