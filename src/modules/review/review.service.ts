import { ApiError } from '../../utils/ApiError';
import { Types } from 'mongoose';
import { Review } from './review.model';
import { Product } from '../product/product.model';
import { User } from '../user/user.model';
import { Order } from '../order/order.model';
import { deleteImageKitFile } from '../imagekit/imagekit.service';
import { pickWritable } from '../_shared/pickWritable';
import { executePagedQuery, buildMongooseQuery, type PagedResult } from '../../utils/queryBuilder';
import {
  REVIEW_QUERY_CONFIG,
  type IReview,
  type PublicReview,
  type ReviewDoc,
  type ReviewKind,
  type ReviewStatus,
} from './review.interface';

const WRITABLE_REVIEW_KEYS = [
  'rating',
  'title',
  'comment',
  'images',
  'status',
  'isActive',
  'kind',
  'product',
  'order',
  'size',
] as const;

/**
 * The order statuses a customer may review an item from.
 *
 * Only a DELIVERED order is reviewable — the shopper must have the goods
 * in hand before rating them. `returned` is deliberately excluded: a
 * returned order is not a satisfied customer.
 */
export const REVIEWABLE_ORDER_STATUSES = ['delivered'] as const;

/* ============================================================
 * Dedupe keys — the server-computed uniqueness rule
 * ============================================================ */

/**
 * The key for a product review: one per (order, product, size).
 *
 * The ORDER is in the key, so the same fragrance bought and reviewed
 * again in a later order is a NEW review, not a duplicate. The SIZE is
 * in the key, so 10ml and 30ml are rated separately. The QUANTITY is
 * not, so buying two bottles of the same size still earns one review.
 */
export function buildProductReviewDedupeKey(
  orderId: string,
  productId: string,
  size: string
): string {
  return `p:${orderId}:${productId}:${size}`;
}

/** The key for a global review: one per customer. */
export function buildGlobalReviewDedupeKey(customerId: string): string {
  return `g:${customerId}`;
}

/* ============================================================
 * Public shape
 * ============================================================ */

export async function toPublicReview(doc: ReviewDoc | null): Promise<PublicReview> {
  if (!doc) throw ApiError.notFound('Review not found');
  const raw = doc as unknown as Record<string, unknown> & { _id?: unknown };

  const kind: ReviewKind = raw.kind === 'global' ? 'global' : 'product';

  /**
   * A GLOBAL review has no product — so there is nothing to look up.
   * A product review does, and the lookup is what gives the storefront
   * a slug to link to.
   */
  let product: PublicReview['product'] = null;
  if (doc.product) {
    const p = await Product.findById(doc.product).select('name slug').lean().exec();
    product = {
      id: String(doc.product),
      name: (p as { name?: string } | undefined)?.name ?? '',
      slug: (p as { slug?: string } | undefined)?.slug ?? '',
    };
  }

  const customer = await User.findById(doc.customer).select('name').lean().exec();

  let order: PublicReview['order'] = null;
  if (doc.order) {
    const o = await Order.findById(doc.order).select('orderNumber').lean().exec();
    order = {
      id: String(doc.order),
      orderNumber: (o as { orderNumber?: string } | undefined)?.orderNumber ?? '',
    };
  }

  return {
    id: raw._id ? String(raw._id) : '',
    kind,
    product,
    order,
    size: doc.size ?? null,
    customer: {
      id: String(doc.customer),
      name: (customer as { name?: string } | undefined)?.name ?? '',
    },
    rating: (raw.rating as number) ?? 0,
    title: (raw.title as string) ?? '',
    comment: (raw.comment as string) ?? '',
    images: ((raw.images as PublicReview['images']) ?? []).filter(
      (i) => i && (i.url || i.fileId)
    ),
    status: raw.status as ReviewStatus,
    isActive: raw.isActive !== false,
    createdAt: raw.createdAt ? new Date(raw.createdAt as Date).toISOString() : undefined,
    updatedAt: raw.updatedAt ? new Date(raw.updatedAt as Date).toISOString() : undefined,
  };
}

/* ============================================================
 * Creation
 * ============================================================ */

export interface CreateReviewInput {
  kind?: ReviewKind;
  product?: string;
  order?: string;
  size?: string;
  /**
   * The customer the review is filed against.
   *
   * For a GLOBAL review this is REQUIRED — there is no order to read it
   * from, because a Facebook/WhatsApp buyer never signed in.
   *
   * For a PRODUCT review it is IGNORED: the order already knows who it
   * belongs to, so the customer is derived from the order. An admin
   * cannot file a product review against somebody else's purchase.
   */
  customer?: string;
  rating: number;
  title: string;
  comment: string;
  images?: { url: string; fileId: string }[];
  /** Admin-only. A customer's review always starts pending. */
  status?: ReviewStatus;
}

/**
 * Creates a review of either kind.
 *
 * The `dedupeKey` is ALWAYS computed here — a client-supplied key is
 * never trusted, because the whole uniqueness rule depends on it.
 */
export async function createReview(input: CreateReviewInput): Promise<PublicReview> {
  const kind: ReviewKind = input.kind === 'global' ? 'global' : 'product';

  let dedupeKey: string;
  let customerId: string;

  if (kind === 'global') {
    if (!input.customer) {
      throw ApiError.badRequest('A global review requires a customer');
    }
    customerId = input.customer;
    dedupeKey = buildGlobalReviewDedupeKey(customerId);
  } else {
    if (!input.product || !input.order || !input.size) {
      throw ApiError.badRequest(
        'A product review requires a product, an order and a size'
      );
    }

    /**
     * The customer comes FROM THE ORDER, never from the request body.
     *
     * The order knows its owner, so there is no reason to ask the caller
     * for a customer id — and every reason not to: an admin picking a
     * Mongo id by hand is how a review ends up filed against the wrong
     * person. Reading it off the order also means the review can never
     * claim to belong to someone who did not make that purchase.
     */
    const order = await Order.findById(input.order)
      .select('customer items')
      .lean()
      .exec();
    if (!order) throw ApiError.notFound('Order not found');

    const orderCustomer = String(order.customer ?? '');
    if (!orderCustomer) {
      throw ApiError.badRequest(
        'That order has no customer account, so it cannot be reviewed'
      );
    }
    customerId = orderCustomer;

    /* The order must actually contain that (product, size) line. */
    const hasLine = (order.items ?? []).some(
      (it) =>
        String((it as { product?: unknown }).product) === input.product &&
        (it as { size?: string }).size === input.size
    );
    if (!hasLine) {
      throw ApiError.badRequest('That item is not part of this order');
    }

    dedupeKey = buildProductReviewDedupeKey(
      input.order,
      input.product,
      input.size
    );
  }

  try {
    const doc = await Review.create({
      kind,
      product: kind === 'product' ? input.product : undefined,
      order: kind === 'product' ? input.order : undefined,
      size: kind === 'product' ? input.size : undefined,
      customer: customerId,
      rating: input.rating,
      title: input.title,
      comment: input.comment,
      images: input.images ?? [],
      status: input.status ?? 'pending',
      dedupeKey,
    });
    return toPublicReview(doc);
  } catch (err: unknown) {
    if (
      err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code: unknown }).code === 11000
    ) {
      throw ApiError.badRequest(
        kind === 'global'
          ? 'You have already posted a review'
          : 'You have already reviewed this item from this order'
      );
    }
    throw err;
  }
}

/* ============================================================
 * Admin helpers — picking what to review
 * ============================================================ */

/**
 * The orders of ONE customer, with the lines inside them.
 *
 * WHY THIS EXISTS
 * ---------------
 * When an admin writes a PRODUCT review on a customer's behalf, they need
 * to pick the order and then the item line — and they must not be asked
 * to type Mongo ids to do it. This gives the admin panel exactly the
 * choices that are valid: the customer's real orders, and inside each
 * one the (product, size) lines that actually exist.
 *
 * Every order comes back with its lines ALREADY REVIEWED flagged, so the
 * admin cannot pick a line that already has a review on it.
 */
export async function listCustomerOrdersForReview(
  customerId: string
): Promise<
  Array<{
    id: string;
    orderNumber: string;
    orderStatus: string;
    placedAt: string;
    items: Array<{
      productId: string;
      productName: string;
      productSlug: string;
      size: string;
      quantity: number;
      isReviewed: boolean;
    }>;
  }>
> {
  const orders = await Order.find({ customer: customerId })
    .sort({ createdAt: -1 })
    .populate('items.product', 'name slug')
    .lean()
    .exec();

  const orderIds = orders.map((o) => String(o._id));

  /* Every product review this customer has already written, keyed by
     `<orderId>:<productId>:<size>` — the same shape as the dedupe key
     minus its `p:` prefix. */
  const existing = orderIds.length
    ? await Review.find({
        customer: customerId,
        kind: 'product',
        order: { $in: orderIds },
      })
        .select('order product size')
        .lean()
        .exec()
    : [];

  const reviewed = new Set(
    existing.map((r) => {
      const d = r as unknown as { order?: unknown; product?: unknown; size?: unknown };
      return `${String(d.order)}:${String(d.product)}:${String(d.size)}`;
    })
  );

  return orders.map((o) => {
    const orderId = String(o._id);
    const lines = (o.items ?? []) as unknown as Array<{
      product?: unknown;
      size?: string;
      quantity?: number;
    }>;

    return {
      id: orderId,
      orderNumber: o.orderNumber ?? orderId.slice(-6).toUpperCase(),
      orderStatus: o.orderStatus,
      placedAt: o.createdAt?.toISOString?.() ?? '',
      items: lines.map((it) => {
        /* `items.product` is POPULATED above, so it is an object with
           name/slug — but fall back to the raw id if the product was
           deleted from the catalog in the meantime. */
        const p = it.product as unknown as {
          _id?: unknown;
          name?: string;
          slug?: string;
        };
        const productId = String(p?._id ?? it.product);
        return {
          productId,
          productName: p?.name ?? 'Unknown product',
          productSlug: p?.slug ?? '',
          size: it.size ?? '',
          quantity: it.quantity ?? 1,
          isReviewed: reviewed.has(`${orderId}:${productId}:${it.size}`),
        };
      }),
    };
  });
}

/* ============================================================
 * Reads
 * ============================================================ */

/**
 * The admin review list.
 *
 * The refs are POPULATED here — the admin table renders the product
 * name and the customer's name, so a bare ObjectId string would render
 * as `undefined` in the UI. A GLOBAL review has no product, so its
 * `product` comes back null rather than an empty object.
 */
export async function listReviews(
  queryStr: Record<string, unknown>
): Promise<PagedResult<IReview>> {
  const built = buildMongooseQuery<IReview>(
    queryStr,
    REVIEW_QUERY_CONFIG
  );

  const [raw, total] = await Promise.all([
    Review.find(built.filter)
      .sort(built.sort)
      .skip(built.skip)
      .limit(built.limit)
      .populate('product', 'name slug')
      .populate('customer', 'name')
      .populate('order', 'orderNumber')
      .lean<IReview[]>()
      .exec(),
    Review.countDocuments(built.filter).exec(),
  ]);

  const results = raw.map((doc) => {
    const d = doc as unknown as Record<string, unknown>;
    if (d._id !== undefined && d.id === undefined) {
      d.id = String(d._id);
    }
    delete d._id;
    delete d.__v;
    return d as unknown as IReview;
  });

  return {
    results,
    page: built.page,
    limit: built.limit,
    total,
    totalPages: total === 0 ? 0 : Math.ceil(total / built.limit),
  };
}

export async function getReviewById(id: string): Promise<PublicReview> {
  const doc = await Review.findById(id);
  return toPublicReview(doc);
}

/**
 * Looks a review up by its server-computed dedupe key.
 *
 * Used by the customer endpoints to answer "has this already been
 * reviewed?" with a readable message BEFORE the unique index rejects
 * the write.
 */
export function findReviewByDedupeKey(dedupeKey: string) {
  return Review.findOne({ dedupeKey });
}

/**
 * The order-item keys a customer has ALREADY reviewed.
 *
 * Returned as `"<productId>:<size>"` strings — the same shape the
 * storefront uses to key an order line, so the client can compare an
 * order's items against it without knowing anything about reviews.
 *
 * Used to show a "Write a review" action only where one is still due.
 */
export async function getReviewedItemKeys(
  customerId: string,
  orderIds: string[]
): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set<string>();
  const docs = await Review.find({
    customer: customerId,
    kind: 'product',
    order: { $in: orderIds },
  })
    .select('product order size')
    .lean()
    .exec();

  const keys = new Set<string>();
  for (const d of docs) {
    const product = String((d as { product?: unknown }).product ?? '');
    const size = String((d as { size?: unknown }).size ?? '');
    if (product && size) keys.add(`${product}:${size}`);
  }
  return keys;
}

/* ============================================================
 * Updates
 * ============================================================ */

export async function updateReview(
  id: string,
  input: Partial<IReview>
): Promise<PublicReview> {
  const existing = await Review.findById(id);
  if (!existing) throw ApiError.notFound('Review not found');

  const set = pickWritable(
    input as Record<string, unknown>,
    WRITABLE_REVIEW_KEYS
  );

  /* If images are replaced, fire-and-forget delete the old ones. */
  if (Array.isArray(input.images)) {
    const oldIds = (existing.images ?? [])
      .map((i) => (i as { fileId?: string }).fileId)
      .filter((x): x is string => !!x);
    const incomingIds = new Set(
      input.images
        .map((i) => i.fileId)
        .filter((x): x is string => !!x)
    );
    for (const oldId of oldIds) {
      if (!incomingIds.has(oldId)) void deleteImageKitFile(oldId);
    }
  }

  const doc = await Review.findOneAndUpdate(
    { _id: id },
    { $set: set },
    { new: true, runValidators: true, context: 'query' }
  );
  if (!doc) throw ApiError.notFound('Review not found');

  /* If status was changed by hand, recompute averages either way. */
  await recomputeRatingFor(doc);
  return toPublicReview(doc);
}

export async function setReviewStatus(
  id: string,
  status: ReviewStatus
): Promise<PublicReview> {
  const existing = await Review.findById(id);
  if (!existing) throw ApiError.notFound('Review not found');

  const doc = await Review.findOneAndUpdate(
    { _id: id },
    { $set: { status } },
    { new: true, runValidators: true, context: 'query' }
  );
  if (!doc) throw ApiError.notFound('Review not found');

  await recomputeRatingFor(doc);
  return toPublicReview(doc);
}

export async function approveReview(id: string): Promise<PublicReview> {
  return setReviewStatus(id, 'approved');
}

export async function rejectReview(id: string): Promise<PublicReview> {
  return setReviewStatus(id, 'rejected');
}

export async function deleteReview(id: string): Promise<PublicReview> {
  const doc = await Review.findByIdAndDelete(id);
  if (!doc) throw ApiError.notFound('Review not found');
  /* Best-effort cleanup of any ImageKit files attached to the review. */
  for (const img of doc.images ?? []) {
    const fileId = (img as { fileId?: string }).fileId;
    if (fileId) void deleteImageKitFile(fileId);
  }
  await recomputeRatingFor(doc);
  return toPublicReview(doc);
}

/**
 * Recomputes the product's average rating — but ONLY for a review that
 * actually has a product.
 *
 * A GLOBAL review has none. Without this guard the call would be
 * `recomputeProductRating('undefined')`, and `Product.findByIdAndUpdate`
 * throws a CastError on that — so approving, rejecting, updating or
 * deleting a global review would blow up.
 */
async function recomputeRatingFor(doc: {
  product?: unknown;
}): Promise<void> {
  if (!doc.product) return;
  await recomputeProductRating(String(doc.product));
}

/**
 * Aggregate approved reviews for a product and rewrite `averageRating` +
 * `reviewCount` on the parent Product. Idempotent — safe to call after
 * approve/reject/delete.
 *
 * ⚠️ The `$match` needs an ObjectId, NOT the hex string. In an
 * aggregation pipeline there is no schema casting, so
 * `{ product: '6adcbfa8...' }` matches nothing at all — the average
 * would silently stay 0 forever.
 */
async function recomputeProductRating(productId: string): Promise<void> {
  const objectId = new Types.ObjectId(productId);
  const stats = await Review.aggregate<{
    _id: null;
    avg: number | null;
    n: number;
  }>([
    {
      $match: {
        product: objectId,
        kind: 'product',
        status: 'approved',
        isActive: true,
      },
    },
    { $group: { _id: null, avg: { $avg: '$rating' }, n: { $sum: 1 } } },
  ]);
  const row = stats[0];
  await Product.findByIdAndUpdate(objectId, {
    $set: {
      averageRating: row && row.n > 0 ? Number((row.avg ?? 0).toFixed(2)) : 0,
      reviewCount: row?.n ?? 0,
    },
  });
}
