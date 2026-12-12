import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Application } from 'express';
import { createApp } from '../app';
import {
  connectTestDb,
  disconnectTestDb,
  clearTestDb,
  seedTaxonomy,
  seedProducts,
  type TaxonomyFixture,
} from './harness';
import { Review } from '../modules/review/review.model';
import { Order } from '../modules/order/order.model';
import { Product } from '../modules/product/product.model';
import { User } from '../modules/user/user.model';
import { toPublicReview } from '../modules/review/review.service';
import mongoose from 'mongoose';

/**
 * End-to-end HTTP tests for the PUBLIC reviews endpoint.
 *
 * The storefront's review section used to be permanently empty: the product
 * adapter hardcoded `reviews: []` and the only reviews endpoint was
 * admin-only. These tests lock in that:
 *
 *   - approved + active reviews ARE served publicly
 *   - pending / rejected / inactive reviews are NOT
 *   - the reviewer is shown by NAME, but their identity is never leaked
 *     (no id, no email, no phone)
 *   - a review whose product is gone is dropped, not shown as an orphan
 *
 * They also cover the GLOBAL reviews — the Facebook/WhatsApp ones — which
 * are the landing-page grid:
 *
 *   - a global review may have NO customer (it falls back to
 *     "Verified Customer")
 *   - a global review may have only a comment, or only a photo, or both
 *   - a global review with NEITHER is refused at the database level
 *   - a global review never leaks an id or an email
 *   - global reviews are NOT served under the default `kind=product`
 */

let app: Application;
let tax: TaxonomyFixture;
let productId: mongoose.Types.ObjectId;
let otherProductId: mongoose.Types.ObjectId;
let customerId: mongoose.Types.ObjectId;

interface PublicReviewRow {
  id: string;
  rating: number;
  title: string;
  comment: string;
  images: { url: string }[];
  author: string;
  verified: boolean;
  date: string;
  product?: {
    id: string;
    name: string;
    slug: string;
    image: string;
    brandName: string;
    averageRating: number;
  };
}

beforeAll(async () => {
  await connectTestDb();
  app = createApp();
});

afterAll(async () => {
  await disconnectTestDb();
});

beforeEach(async () => {
  await clearTestDb();
  tax = await seedTaxonomy();
  const ids = await seedProducts(tax, [
    { name: 'Sauvage', brand: tax.brands.Dior, prices: [1200] },
    { name: 'Bleu de Chanel', brand: tax.brands.Chanel, prices: [1500] },
  ]);
  productId = ids.Sauvage;
  otherProductId = ids['Bleu de Chanel'];

  const customer = await User.create({
    name: 'Real Customer Name',
    email: `customer-${Date.now()}@example.com`,
    mobile: '01700000000',
    password: 'hashed-password',
  });
  customerId = customer._id;
});

async function makeReview(overrides: Record<string, unknown> = {}) {
  /**
   * A fresh customer per review. The schema enforces ONE review per
   * (product, customer), so reusing the same customer for several reviews on
   * the same product would be a duplicate-key error — not a moderation
   * scenario.
   */
  const customer = await User.create({
    name: `Customer ${Math.random().toString(36).slice(2, 10)}`,
    email: `customer-${Math.random().toString(36).slice(2, 10)}@example.com`,
    mobile: `01${Math.floor(Math.random() * 900000000 + 100000000)}`,
    password: 'hashed-password',
  });

  /**
   * The product this review is about. It may be overridden so the same
   * helper can build a review of the second product.
   */
  const reviewProduct =
    (overrides.product as mongoose.Types.ObjectId | undefined) ?? productId;

  /**
   * A product review is written AGAINST an order — the order proves the
   * customer bought the item, and it is part of the dedupe key, so the
   * same product in two orders earns two reviews.
   *
   * The schema enforces this shape on direct DB writes too (the
   * `pre('validate')` hook), so the fixture has to carry it — a review
   * with no order and no size is rejected before it ever reaches the
   * endpoint under test.
   */
  const order = await Order.create({
    customer: customer._id,
    orderSource: 'online',
    items: [
      {
        product: reviewProduct,
        size: '10ml',
        quantity: 1,
        millilitres: 10,
        unitPrice: 1200,
        totalPrice: 1200,
        productSnapshot: {
          name: 'Sauvage',
          slug: 'sauvage',
          image: { url: '', fileId: '' },
        },
      },
    ],
    subtotal: 1200,
    shippingCharge: 0,
    total: 1200,
    shippingAddress: {
      label: 'Home',
      district: 'Dhaka',
      area: 'Dhanmondi',
      address: 'Test address',
    },
  });

  /**
   * The dedupe key is ALWAYS computed by the server; a client-supplied one
   * is never trusted. The fixture builds the same shape the service does,
   * with a unique order per review so the unique index is satisfied.
   */
  const dedupeKey = `p:${order._id}:${reviewProduct}:10ml`;

  return Review.create({
    kind: 'product',
    product: reviewProduct,
    order: order._id,
    size: '10ml',
    customer: customer._id,
    rating: 5,
    title: 'Superb scent',
    comment: 'Lasts all day and the projection is beautiful.',
    images: [{ url: 'https://img.test/review.jpg', fileId: 'file_r' }],
    status: 'approved',
    isActive: true,
    dedupeKey,
    ...overrides,
  });
}

describe('GET /api/public/reviews — the storefront review feed', () => {
  it('returns approved active reviews with their product details', async () => {
    await makeReview();

    const res = await request(app).get('/api/public/reviews').expect(200);

    expect(res.body.success).toBe(true);
    const data = res.body.data as PublicReviewRow[];
    expect(Array.isArray(data)).toBe(true);
    expect(data).toHaveLength(1);
    expect(data[0].title).toBe('Superb scent');
    expect(data[0].comment).toContain('Lasts all day');
    expect(data[0].rating).toBe(5);
    expect(data[0].product?.name).toBe('Sauvage');
    expect(data[0].product?.slug).toBeTruthy();
    expect(data[0].product?.image).toBeTruthy();
    expect(data[0].product?.brandName).toBe('Dior');
  });

  it('shows the customer NAME as the author of a product review', async () => {
    /**
     * The review card used to read "Verified Customer" on every product
     * review. It now shows the customer's own name — the anonymous label
     * is only the fallback for a review with no name to show.
     */
    const review = await makeReview();
    const reviewerName =
      (await User.findById(review.customer).select('name').lean().exec())?.name ?? '';

    expect(reviewerName).toBeTruthy();

    const res = await request(app).get('/api/public/reviews').expect(200);

    const data = res.body.data as PublicReviewRow[];
    expect(data).toHaveLength(1);
    expect(data[0].author).toBe(reviewerName);
  });

  it('HIDES pending and rejected reviews — moderation still applies', async () => {
    await makeReview({ title: 'Approved one' });
    await makeReview({
      title: 'Pending one',
      status: 'pending',
      product: otherProductId,
    });
    await makeReview({
      title: 'Rejected one',
      status: 'rejected',
      product: otherProductId,
    });

    const res = await request(app).get('/api/public/reviews').expect(200);
    const data = res.body.data as PublicReviewRow[];
    expect(data).toHaveLength(1);
    expect(data[0].title).toBe('Approved one');
  });

  it('HIDES inactive reviews', async () => {
    await makeReview({ title: 'Hidden', isActive: false });

    const res = await request(app).get('/api/public/reviews').expect(200);
    expect(res.body.data as PublicReviewRow[]).toHaveLength(0);
  });

  it('shows the reviewer NAME but NEVER leaks their id, email or phone', async () => {
    /**
     * The storefront shows the customer's CHOSEN NAME — a wall of
     * "Verified Customer" reads as fake, and the customer signed in to
     * post the review.
     *
     * The identity behind the name is still private: no Mongo id, no
     * email, no phone.
     */
    const review = await makeReview();
    const reviewerName =
      (await User.findById(review.customer).select('name').lean().exec())?.name ?? '';

    const res = await request(app).get('/api/public/reviews').expect(200);
    const raw = JSON.stringify(res.body.data);

    expect(raw).not.toContain('customer-');
    expect(raw).not.toContain('@example.com');
    expect(raw).not.toContain(String(customerId));
    expect(raw).not.toContain('Real Customer Name');

    const row = (res.body.data as PublicReviewRow[])[0];
    expect(row.author).toBe(reviewerName);
    expect(row.author).not.toBe('Verified Customer');
    expect(row.verified).toBe(true);
  });

  it('drops a review whose product has been deleted', async () => {
    await makeReview({ title: 'Orphan' });
    await Product.findByIdAndUpdate(productId, {
      $set: { deletedAt: new Date() },
    });

    const res = await request(app).get('/api/public/reviews').expect(200);
    expect(res.body.data as PublicReviewRow[]).toHaveLength(0);
  });

  it('drops a review whose product was deactivated', async () => {
    await makeReview({ title: 'Inactive product' });
    await Product.findByIdAndUpdate(productId, { $set: { isActive: false } });

    const res = await request(app).get('/api/public/reviews').expect(200);
    expect(res.body.data as PublicReviewRow[]).toHaveLength(0);
  });

  it('can be scoped to a single product', async () => {
    await makeReview({ title: 'For Sauvage' });
    await makeReview({
      title: 'For Bleu',
      product: otherProductId,
    });

    const res = await request(app)
      .get(`/api/public/reviews?product=${otherProductId}`)
      .expect(200);

    const data = res.body.data as PublicReviewRow[];
    expect(data).toHaveLength(1);
    expect(data[0].title).toBe('For Bleu');
  });

  it('returns an empty array — not an error — when there are no reviews', async () => {
    const res = await request(app).get('/api/public/reviews').expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual([]);
  });

  it('does NOT require authentication', async () => {
    // No Authorization header — this is the storefront path.
    const res = await request(app).get('/api/public/reviews').expect(200);
    expect(res.body.success).toBe(true);
  });
});

/* ============================================================
 * The GLOBAL reviews — the landing-page card grid
 * ============================================================ */

/**
 * Builds a GLOBAL review directly in the database.
 *
 * The dedupe key is computed the way the service computes it:
 *   - with a customer → `g:<customerId>` (one per customer)
 *   - without one      → `g:anon:<uuid>` (a throwaway key)
 *
 * The overrides let a test build the shapes the admin form allows:
 * a comment-only review, a photo-only review, or both.
 */
async function makeGlobalReview(
  overrides: {
    customer?: mongoose.Types.ObjectId | null;
    comment?: string;
    title?: string;
    images?: { url: string; fileId: string }[];
  } = {}
) {
  const hasCustomer = overrides.customer !== undefined;
  const customer = hasCustomer ? overrides.customer : null;

  const dedupeKey = customer
    ? `g:${String(customer)}`
    : `g:anon:${Math.random().toString(36).slice(2)}${Date.now()}`;

  return Review.create({
    kind: 'global',
    customer: customer ?? undefined,
    rating: 5,
    title: overrides.title ?? 'Beautiful bottle',
    comment: overrides.comment ?? 'Smells amazing, ordered again already.',
    images: overrides.images ?? [{ url: 'https://img.test/global.jpg', fileId: 'file_g' }],
    status: 'approved',
    isActive: true,
    dedupeKey,
  });
}

describe('GET /api/public/reviews?kind=global — the landing-page grid', () => {
  it('serves a global review WITH a customer, showing the customer name', async () => {
    const named = await User.create({
      name: 'WhatsApp Buyer',
      email: `buyer-${Date.now()}@example.com`,
      mobile: '01700000001',
      password: 'hashed-password',
    });
    await makeGlobalReview({ customer: named._id });

    const res = await request(app)
      .get('/api/public/reviews?kind=global')
      .expect(200);

    const data = res.body.data as PublicReviewRow[];
    expect(data).toHaveLength(1);
    expect(data[0].author).toBe('WhatsApp Buyer');
    expect(data[0].comment).toContain('Smells amazing');
  });

  it('serves a CUSTOMERLESS global review as "Verified Customer"', async () => {
    await makeGlobalReview({ customer: null });

    const res = await request(app)
      .get('/api/public/reviews?kind=global')
      .expect(200);

    const data = res.body.data as PublicReviewRow[];
    expect(data).toHaveLength(1);
    expect(data[0].author).toBe('Verified Customer');
  });

  it('falls back to "Verified Customer" when the customer is GONE', async () => {
    /**
     * The review outlives the customer: an admin attached a buyer who
     * later had their account removed. The review is still valid, but
     * there is no name left to show — so the anonymous fallback applies.
     */
    const named = await User.create({
      name: 'Deleted Buyer',
      email: `deleted-${Date.now()}@example.com`,
      mobile: '01700000009',
      password: 'hashed-password',
    });
    await makeGlobalReview({ customer: named._id });

    await User.findByIdAndDelete(named._id);

    const res = await request(app)
      .get('/api/public/reviews?kind=global')
      .expect(200);

    const data = res.body.data as PublicReviewRow[];
    expect(data).toHaveLength(1);
    expect(data[0].author).toBe('Verified Customer');
  });

  it('REFUSES a COMMENT-ONLY global review — a photo is required', async () => {
    /**
     * A global review is PHOTO-ONLY. The landing-page card shows the
     * photo and nothing else, so a comment with no photo cannot be
     * displayed at all — it must never reach the database.
     */
    await expect(
      makeGlobalReview({
        customer: null,
        title: '',
        comment: 'The seller was very helpful on WhatsApp.',
        images: [],
      })
    ).rejects.toThrow(/photo is required/i);
  });

  it('serves an IMAGE-ONLY global review — no comment needed', async () => {
    await makeGlobalReview({
      customer: null,
      title: '',
      comment: '',
      images: [{ url: 'https://img.test/only.jpg', fileId: 'file_only' }],
    });

    const res = await request(app)
      .get('/api/public/reviews?kind=global')
      .expect(200);

    const data = res.body.data as PublicReviewRow[];
    expect(data).toHaveLength(1);
    expect(data[0].comment).toBe('');
    expect(data[0].title).toBe('');
    expect(data[0].images[0].url).toBe('https://img.test/only.jpg');
  });

  it('REFUSES a global review with neither a comment nor a photo', async () => {
    await expect(
      makeGlobalReview({ customer: null, title: '', comment: '', images: [] })
    ).rejects.toThrow(/photo is required/i);
  });

  it('NEVER leaks the reviewer identity of a global review', async () => {
    const named = await User.create({
      name: 'Private Buyer',
      email: `private-${Date.now()}@example.com`,
      mobile: '01700000002',
      password: 'hashed-password',
    });
    await makeGlobalReview({ customer: named._id });

    const res = await request(app)
      .get('/api/public/reviews?kind=global')
      .expect(200);

    const raw = JSON.stringify(res.body.data);
    expect(raw).not.toContain('@example.com');
    expect(raw).not.toContain(String(named._id));
  });

  it('does NOT serve global reviews under the default kind=product', async () => {
    await makeGlobalReview({ customer: null });

    const res = await request(app).get('/api/public/reviews').expect(200);
    expect(res.body.data as PublicReviewRow[]).toHaveLength(0);
  });

  it('drops a legacy global row that has neither a comment nor a photo', async () => {
    /**
     * Hand-written past the model hook, so the database is bypassed on
     * purpose — this is the legacy/hand-edited case the public endpoint
     * has to survive.
     */
    await Review.collection.insertOne({
      kind: 'global',
      rating: 5,
      title: 'Old row',
      comment: '',
      images: [],
      status: 'approved',
      isActive: true,
      dedupeKey: `g:anon:legacy-${Date.now()}`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await request(app)
      .get('/api/public/reviews?kind=global')
      .expect(200);

    expect(res.body.data as PublicReviewRow[]).toHaveLength(0);
  });
});

/**
 * THE PAGINATION ENVELOPE.
 *
 * The landing-page grid caps itself at 24 cards, so the global reviews
 * past that point were reachable NOWHERE — the `/reviews` page lists the
 * PRODUCT reviews only. The "view all" page needs to walk through them.
 *
 * `?page` and `?limit` are OPTIONAL: without them the response is the
 * exact flat array it always was, so every existing caller is untouched.
 * With them the counts ride alongside in `meta` — `data` stays a flat
 * array, so a client that already parses it does not have to change.
 */
describe('GET /api/public/reviews — pagination', () => {
  it('returns the WHOLE set with no meta when no page is asked for', async () => {
    await makeGlobalReview({ customer: null });
    await makeGlobalReview({ customer: null });

    const res = await request(app)
      .get('/api/public/reviews?kind=global')
      .expect(200);

    expect(res.body.data as PublicReviewRow[]).toHaveLength(2);
    /* No `meta` — the legacy flat-array contract is untouched. */
    expect(res.body.meta).toBeUndefined();
  });

  it('walks through the global reviews one page at a time', async () => {
    /**
     * Five photos, three to a page — two pages, and the last one holds
     * the remaining two.
     */
    for (let i = 0; i < 5; i++) {
      await makeGlobalReview({ customer: null });
    }

    const page1 = await request(app)
      .get('/api/public/reviews?kind=global&page=1&limit=3')
      .expect(200);

    expect(page1.body.data as PublicReviewRow[]).toHaveLength(3);
    expect(page1.body.meta).toMatchObject({
      page: 1,
      limit: 3,
      total: 5,
      totalPages: 2,
    });

    const page2 = await request(app)
      .get('/api/public/reviews?kind=global&page=2&limit=3')
      .expect(200);

    expect(page2.body.data as PublicReviewRow[]).toHaveLength(2);
    expect(page2.body.meta).toMatchObject({ page: 2, total: 5, totalPages: 2 });

    /* The two pages must not overlap — the same photo on both would mean
       the skip is broken and the shopper sees a duplicate. */
    const ids1 = (page1.body.data as PublicReviewRow[]).map((r) => r.id);
    const ids2 = (page2.body.data as PublicReviewRow[]).map((r) => r.id);
    expect(ids1.filter((id) => ids2.includes(id))).toHaveLength(0);
  });

  it('reports an HONEST total — a photo-less row is not counted', async () => {
    /**
     * A legacy row with no photo is dropped by the query. If the count
     * were computed before that drop, the total would promise a page
     * that renders nothing.
     */
    await makeGlobalReview({ customer: null });
    await Review.collection.insertOne({
      kind: 'global',
      rating: 5,
      title: 'No photo',
      comment: 'Legacy row with no picture',
      images: [],
      status: 'approved',
      isActive: true,
      dedupeKey: `g:anon:nophoto-${Date.now()}`,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await request(app)
      .get('/api/public/reviews?kind=global&page=1&limit=12')
      .expect(200);

    expect(res.body.data as PublicReviewRow[]).toHaveLength(1);
    expect(res.body.meta).toMatchObject({ total: 1, totalPages: 1 });
  });

  it('reports an empty page past the end without lying about the total', async () => {
    await makeGlobalReview({ customer: null });

    const res = await request(app)
      .get('/api/public/reviews?kind=global&page=9&limit=12')
      .expect(200);

    expect(res.body.data as PublicReviewRow[]).toHaveLength(0);
    expect(res.body.meta).toMatchObject({ page: 9, total: 1, totalPages: 1 });
  });

  it('does NOT count a product review whose product is GONE', async () => {
    /**
     * The orphan-drop happens AFTER the query, so the raw count would
     * include the row and promise a page that renders nothing.
     */
    await makeReview({ product: productId });
    await makeReview({ product: otherProductId });
    await Product.findByIdAndDelete(otherProductId);

    const res = await request(app)
      .get('/api/public/reviews?page=1&limit=12')
      .expect(200);

    expect(res.body.data as PublicReviewRow[]).toHaveLength(1);
    expect(res.body.meta).toMatchObject({ total: 1, totalPages: 1 });
  });

  it('falls back to sane values for a nonsense page or limit', async () => {
    await makeGlobalReview({ customer: null });

    const res = await request(app)
      .get('/api/public/reviews?kind=global&page=-3&limit=0')
      .expect(200);

    expect(res.body.meta).toMatchObject({ page: 1, limit: 12 });
  });
});

describe('toPublicReview — a customerless global review', () => {
  it('does NOT throw and returns a null customer', async () => {
    const doc = await makeGlobalReview({ customer: null });

    /**
     * `User.findById(undefined)` throws a Mongoose CastError, so this
     * lookup has to be guarded. Every read path — GET, POST, PUT,
     * approve, reject, DELETE — goes through this function, so an
     * unguarded lookup would 500 on EVERY one of them.
     */
    const pub = await toPublicReview(doc);

    expect(pub.customer).toBeNull();
    expect(pub.kind).toBe('global');
    expect(pub.title).toBe('Beautiful bottle');
    expect(pub.comment).toContain('Smells amazing');
  });
});
