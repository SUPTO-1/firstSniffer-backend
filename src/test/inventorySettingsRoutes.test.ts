import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { createApp } from '../app';
import { signToken } from '../utils/jwt';
import { Product } from '../modules/product/product.model';
import { InventoryBatch } from '../modules/inventory/inventoryBatch.model';
import { User } from '../modules/user/user.model';
import {
  connectTestDb,
  disconnectTestDb,
  clearTestDb,
  seedTaxonomy,
  type TaxonomyFixture,
} from './harness';

/**
 * Inventory settings ROUTE regression tests.
 *
 * THE BUG THESE LOCK DOWN
 *
 *   The admin's "Inventory settings" dialog saves the safety buffer and
 *   the low-stock threshold through:
 *
 *       PATCH /api/inventory/settings/:id
 *
 *   The route was declared with the param named `:productId`, but the
 *   route was still validated with the shared `idParamSchema`:
 *
 *       export const idParamSchema = z.object({ id: objectId }).strict();
 *
 *   Express therefore handed the validator `{ productId: '...' }`, and
 *   Zod reported BOTH halves of the same mismatch:
 *
 *       - `id` was missing            → "id: Required"
 *       - `productId` was unrecognised → "Unrecognized key(s) in object: 'productId'"
 *
 *   Every save failed, so the settings could never be changed.
 *
 * WHY AN HTTP-LEVEL TEST
 *
 *   The bug lives entirely in the ROUTE — the param name and the schema
 *   are wired together by Express, and no unit test of the service or
 *   the controller could ever see it. Only a real request through the
 *   real router exposes it. That is why this file drives supertest
 *   against the assembled app rather than calling the service directly.
 *
 * THE CONVENTION BEING LOCKED IN
 *
 *   Every module in this codebase names its resource param `:id` and
 *   validates it with `idParamSchema`. The inventory module was the
 *   outlier. These tests assert the param is `:id` by exercising the
 *   routes end-to-end, so a future rename cannot silently reintroduce
 *   the mismatch.
 */

let app: ReturnType<typeof createApp>;
let tax: TaxonomyFixture;
let productId: string;
let adminToken: string;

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

  const product = await Product.create({
    name: 'Dior Sauvage',
    slug: 'dior-sauvage',
    brand: tax.brands.Dior,
    genres: [],
    notes: { top: [], middle: [], base: [] },
    seasons: [],
    occasions: [],
    weathers: [],
    times: [],
    description: '',
    gender: 'unisex',
    aliases: [],
    isActive: true,
    images: [{ url: 'https://img.test/s.png', fileId: 'file_s' }],
    variants: [{ size: '30ml', price: 1250, isActive: true }],
    safetyBufferMl: 0,
    lowStockThresholdMl: 30,
  });
  productId = String(product._id);

  await InventoryBatch.create({
    product: product._id,
    productName: 'Dior Sauvage',
    sourceBottleSizeMl: 100,
    quantity: 4,
    totalMl: 400,
    remainingMl: 400,
    purchaseCost: 15000,
    purchaseDate: new Date(),
    supplier: 'Test',
    notes: '',
    isActive: true,
  });

  /* An admin user, so the route's `authRequired` + `adminOnly` guard
     passes. The token is minted directly rather than through the login
     flow — the OTP dance is irrelevant to what these tests assert. */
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
});

describe('PATCH /api/inventory/settings/:id', () => {
  it('saves the safety buffer and low-stock threshold', async () => {
    const res = await request(app)
      .patch(`/api/inventory/settings/${productId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ safetyBufferMl: 25, lowStockThresholdMl: 60 });

    expect(res.status).toBe(200);
    expect(res.body?.data?.safetyBufferMl).toBe(25);
    expect(res.body?.data?.lowStockThresholdMl).toBe(60);

    /* The values must be persisted on the Product document, not just
       echoed back. */
    const stored = await Product.findById(productId).lean().exec();
    expect(stored?.safetyBufferMl).toBe(25);
    expect(stored?.lowStockThresholdMl).toBe(60);
  });

  it('does not report a missing id or an unrecognised productId', async () => {
    const res = await request(app)
      .patch(`/api/inventory/settings/${productId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ safetyBufferMl: 10 });

    expect(res.status).toBe(200);

    /* The reported symptom was a 400 carrying BOTH of these. Guard the
       exact wording so a regression is unmistakable. */
    const errorText = JSON.stringify(res.body?.errors ?? []);
    expect(errorText).not.toContain('Unrecognized key');
    expect(errorText).not.toContain('productId');
    expect(errorText).not.toContain('id: Required');
  });

  it('rejects an unknown body key instead of silently accepting it', async () => {
    /* The body schema is `.strict()`, so a stray key must still be
       refused — the fix must not have relaxed validation. */
    const res = await request(app)
      .patch(`/api/inventory/settings/${productId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ safetyBufferMl: 10, productId });

    expect(res.status).toBe(400);
    expect(res.body?.message).toBe('Validation failed');
  });

  it('rejects a malformed id', async () => {
    const res = await request(app)
      .patch('/api/inventory/settings/not-an-object-id')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ safetyBufferMl: 10 });

    expect(res.status).toBe(400);
  });

  it('requires authentication', async () => {
    const res = await request(app)
      .patch(`/api/inventory/settings/${productId}`)
      .send({ safetyBufferMl: 10 });

    expect(res.status).toBe(401);
  });

  it('rejects a non-admin caller', async () => {
    const customer = await User.create({
      name: 'Customer',
      email: 'customer@example.com',
      phone: '01711111111',
      password: 'Passw0rd!23',
      role: 'customer',
      isActive: true,
      emailVerified: true,
    });
    const customerToken = signToken({
      sub: String(customer._id),
      email: customer.email ?? undefined,
      role: 'customer',
    });

    const res = await request(app)
      .patch(`/api/inventory/settings/${productId}`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ safetyBufferMl: 10 });

    expect(res.status).toBe(403);
  });
});

describe('GET /api/inventory/settings/:id', () => {
  it('returns the product settings', async () => {
    const res = await request(app)
      .get(`/api/inventory/settings/${productId}`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body?.data?.product).toBe(productId);
    expect(res.body?.data?.safetyBufferMl).toBe(0);
    expect(res.body?.data?.lowStockThresholdMl).toBe(30);
  });
});

describe('GET /api/inventory/stock/:id', () => {
  it('returns the aggregated stock for one product', async () => {
    const res = await request(app)
      .get(`/api/inventory/stock/${productId}`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body?.data?.totalMl).toBe(400);
    expect(res.body?.data?.remainingMl).toBe(400);
  });
});

describe('GET /api/inventory/stock (list)', () => {
  it('lists a product-level row with its rolled-up stock', async () => {
    const res = await request(app)
      .get('/api/inventory/stock')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body?.data?.results?.length).toBeGreaterThan(0);

    const row = res.body.data.results.find(
      (r: { product?: { id?: string } }) => r.product?.id === productId
    );
    expect(row, 'the seeded product must appear in the stock list').toBeTruthy();
    expect(row.totalMl).toBe(400);
    expect(row.sellableMl).toBe(400);
  });
});

/**
 * Guard against the module drifting away from the shared convention
 * again — an id-param schema that does not expect `id` is the root
 * cause of the original bug, so assert the shape directly too.
 */
describe('the inventory id-param schemas expect "id"', () => {
  it('accepts an id and rejects a productId', async () => {
    const { idParamSchema } = await import(
      '../modules/_shared/validation'
    );
    const {
      productStockParamSchema,
      productSettingsParamSchema,
    } = await import('../modules/inventory/inventoryStock.validation');

    const id = String(new mongoose.Types.ObjectId());

    expect(productStockParamSchema.safeParse({ id }).success).toBe(true);
    expect(productSettingsParamSchema.safeParse({ id }).success).toBe(true);

    /* The param the route actually declares must be the one the schema
       expects — this is the exact coupling that broke. */
    expect(productStockParamSchema.safeParse({ productId: id }).success).toBe(
      false
    );
    expect(
      productSettingsParamSchema.safeParse({ productId: id }).success
    ).toBe(false);

    expect(idParamSchema.safeParse({ id }).success).toBe(true);
  });
});
