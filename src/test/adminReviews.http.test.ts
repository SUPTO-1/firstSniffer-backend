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
import { User } from '../modules/user/user.model';
import { signToken } from '../utils/jwt';
import mongoose from 'mongoose';

/**
 * End-to-end HTTP tests for the ADMIN review write rules.
 *
 * A GLOBAL review is the Facebook/WhatsApp testimonial. The rules the
 * admin form enforces are:
 *
 *   - the customer is OPTIONAL — a WhatsApp buyer may never have signed in
 *   - the title and the comment are OPTIONAL — but the review must carry
 *     at least ONE of a comment or a photo
 *   - ONE global review per customer still holds (the dedupe key is
 *     `g:<customerId>`), while a customerless one is unlimited
 *
 * These are the rules that a customerless review made possible, and the
 * empty-card rule that the `pre('validate')` model hook cannot enforce
 * on an update — the model's document middleware does not run on
 * `findOneAndUpdate`.
 */

let app: Application;
let tax: TaxonomyFixture;
let productId: mongoose.Types.ObjectId;
let adminToken: string;
let customerId: mongoose.Types.ObjectId;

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
  ]);
  productId = ids.Sauvage;

  /**
   * An admin user, so the route's `authRequired` + `adminOnly` guard
   * passes. The token is minted directly rather than through the login
   * flow — the OTP dance is irrelevant to what these tests assert.
   */
  const admin = await User.create({
    name: 'Admin',
    email: 'admin@example.com',
    phone: '01700000000',
    password: 'Passw0rd!23',
    role: 'admin',
    isActive: true,
    emailVerified: true,
  });
  adminToken = signToken({
    sub: String(admin._id),
    email: admin.email ?? undefined,
    role: 'admin',
  });

  const customer = await User.create({
    name: 'Real Customer',
    email: `customer-${Date.now()}@example.com`,
    mobile: '01700000003',
    password: 'hashed-password',
  });
  customerId = customer._id;
});

/** The admin's create body for a global review. */
function globalBody(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'global',
    rating: 5,
    title: 'Beautiful bottle',
    comment: 'Smells amazing, ordered again already.',
    images: [{ url: 'https://img.test/global.jpg', fileId: 'file_g' }],
    status: 'approved',
    ...overrides,
  };
}

/** The admin's create body for a product review. */
async function productBody(overrides: Record<string, unknown> = {}) {
  const customer = await User.create({
    name: `Buyer ${Math.random().toString(36).slice(2, 10)}`,
    email: `buyer-${Math.random().toString(36).slice(2, 10)}@example.com`,
    mobile: `01${Math.floor(Math.random() * 900000000 + 100000000)}`,
    password: 'hashed-password',
  });

  const order = await Order.create({
    customer: customer._id,
    orderSource: 'online',
    items: [
      {
        product: productId,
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

  return {
    kind: 'product',
    product: String(productId),
    order: String(order._id),
    size: '10ml',
    rating: 5,
    title: 'Superb scent',
    comment: 'Lasts all day.',
    status: 'approved',
    ...overrides,
  };
}

/**
 * The validation detail of a rejected request.
 *
 * The API answers a zod failure with a generic `message` of
 * "Validation failed" and the ACTUAL cause in `errors[]` — a list of
 * `{ path, message }` pairs. The frontend's `toErrorMessage` joins those
 * into the toast, so this is what the admin actually sees.
 */
function validationMessages(body: { errors?: unknown }): string {
  const errors = Array.isArray(body.errors) ? body.errors : [];
  return errors
    .map((e) =>
      e && typeof e === 'object' && 'message' in e
        ? String((e as { message?: unknown }).message)
        : ''
    )
    .filter(Boolean)
    .join('; ');
}

describe('POST /api/reviews — a global review with no customer', () => {
  it('REFUSES a COMMENT-ONLY global review — a photo is required', async () => {
    /**
     * A global review is PHOTO-ONLY. The landing-page card shows the
     * photo and nothing else, so a comment with no photo cannot be
     * displayed at all.
     */
    const res = await request(app)
      .post('/api/reviews')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(
        globalBody({
          customer: undefined,
          title: '',
          comment: 'The seller was very helpful on WhatsApp.',
          images: [],
        })
      )
      .expect(400);

    expect(validationMessages(res.body)).toMatch(/photo is required/i);
  });

  it('creates an IMAGE-ONLY global review with no customer', async () => {
    const res = await request(app)
      .post('/api/reviews')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(
        globalBody({
          customer: undefined,
          title: '',
          comment: '',
        })
      )
      .expect(201);

    expect(res.body?.data?.kind).toBe('global');
    expect(res.body?.data?.customer).toBeNull();
    expect(res.body?.data?.images?.[0]?.url).toBe('https://img.test/global.jpg');
  });

  it('REFUSES a global review with neither a comment nor a photo', async () => {
    const res = await request(app)
      .post('/api/reviews')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(
        globalBody({
          customer: undefined,
          title: '',
          comment: '',
          images: [],
        })
      )
      .expect(400);

    expect(validationMessages(res.body)).toMatch(/photo is required/i);
  });

  it('allows MORE THAN ONE customerless global review', async () => {
    /**
     * The dedupe key for a customerless review is a throwaway one, so
     * two of them must not collide on the unique index.
     *
     * ⚠️ This also guards the LEGACY `{ product, customer }` compound
     * index: a customerless global review is stored as
     * `{ product: null, customer: null }`, and MongoDB indexes the
     * explicit `null`s — so two of them collided on that index until it
     * was dropped. See `seed/reviewIndexMigration.ts`.
     */
    await request(app)
      .post('/api/reviews')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(globalBody({ customer: undefined }))
      .expect(201);

    await request(app)
      .post('/api/reviews')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(globalBody({ customer: undefined }))
      .expect(201);

    expect(await Review.countDocuments({ kind: 'global' })).toBe(2);
  });

  it('still allows only ONE global review per customer', async () => {
    await request(app)
      .post('/api/reviews')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(globalBody({ customer: String(customerId) }))
      .expect(201);

    const second = await request(app)
      .post('/api/reviews')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(globalBody({ customer: String(customerId) }))
      .expect(400);

    expect(String(second.body?.message ?? '')).toMatch(/already posted a review/i);
  });
});

describe('POST /api/reviews — a product review', () => {
  it('still REQUIRES a comment', async () => {
    const res = await request(app)
      .post('/api/reviews')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(await productBody({ comment: '' }))
      .expect(400);

    expect(validationMessages(res.body)).toMatch(/comment is required/i);
  });

  it('still REQUIRES a headline', async () => {
    const res = await request(app)
      .post('/api/reviews')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(await productBody({ title: '' }))
      .expect(400);

    expect(validationMessages(res.body)).toMatch(/headline is required/i);
  });
});

describe('PUT /api/reviews/:id — the empty-card rule', () => {
  it('REFUSES to clear the photos', async () => {
    const created = await request(app)
      .post('/api/reviews')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(globalBody({ customer: undefined }))
      .expect(201);

    const id = created.body?.data?.id as string;

    /**
     * ⚠️ The model's `pre('validate')` hook does NOT run on
     * `findOneAndUpdate` — `runValidators: true` only runs the per-path
     * validators. So the rule has to be enforced in the service, or an
     * admin could empty the card.
     *
     * A global review is PHOTO-ONLY, so removing the photos is the thing
     * that empties the card — the comment can go, the photo cannot.
     */
    const res = await request(app)
      .put(`/api/reviews/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ comment: '', images: [] })
      .expect(400);

    expect(String(res.body?.message ?? '')).toMatch(/photo is required/i);
  });

  it('ALLOWS clearing the comment when the photos remain', async () => {
    const created = await request(app)
      .post('/api/reviews')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(globalBody({ customer: undefined }))
      .expect(201);

    const id = created.body?.data?.id as string;

    await request(app)
      .put(`/api/reviews/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ comment: '' })
      .expect(200);

    const stored = await Review.findById(id).lean().exec();
    expect(String(stored?.comment ?? '')).toBe('');
    expect(stored?.images?.length ?? 0).toBeGreaterThan(0);
  });

  it('ALLOWS attaching a customer to a customerless global review', async () => {
    const created = await request(app)
      .post('/api/reviews')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(globalBody({ customer: undefined }))
      .expect(201);

    const id = created.body?.data?.id as string;

    const res = await request(app)
      .put(`/api/reviews/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ customer: String(customerId) })
      .expect(200);

    expect(res.body?.data?.customer?.id).toBe(String(customerId));
  });
});
