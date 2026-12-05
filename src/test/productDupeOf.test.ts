import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Application } from 'express';
import mongoose from 'mongoose';
import { createApp } from '../app';
import { Product } from '../modules/product/product.model';
import {
  connectTestDb,
  disconnectTestDb,
  clearTestDb,
  seedTaxonomy,
  type TaxonomyFixture,
} from './harness';
import { signToken } from '../utils/jwt';
import { User } from '../modules/user/user.model';
import { resetRateLimitBuckets } from '../middleware/rateLimiter';

/**
 * THE "DUPE OF" NAME
 * ==================
 *
 * Many perfumes are duplicates of other perfumes. The admin records the
 * NAME of the perfume a product duplicates; the storefront shows that name
 * in bold under the product title.
 *
 * The interesting part is not the field — it is the three gates that
 * could each silently swallow it:
 *
 *   1. The Zod schemas are `.strict()`. A field missing from them makes
 *      EVERY admin product save that carries it fail with a 400.
 *   2. `WRITABLE_PRODUCT_KEYS` is a whitelist. A field missing from it
 *      is dropped by `pickWritable()` without error — the admin sees
 *      "saved" while nothing changes.
 *   3. `toPublicProduct()` maps field by field. A field missing from it
 *      is dropped from the admin-facing shape, so the next Edit save
 *      silently BLANKS the dupe.
 *
 * Each of those has a test below.
 */

let app: Application;
let tax: TaxonomyFixture;
let adminToken: string;

async function seedDupeProduct(overrides: Record<string, unknown> = {}) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc = await (Product as any).create({
    name: 'Midnight Blue',
    slug: 'midnight-blue',
    description: 'A cool, woody fragrance.',
    brand: tax.brands.Dior,
    genres: [],
    notes: { top: [], middle: [], base: [] },
    seasons: [],
    occasions: [],
    weathers: [],
    times: [],
    aliases: [],
    isActive: true,
    images: [{ url: 'https://img.test/m.png', fileId: 'file_m' }],
    variants: [{ size: '10ml', price: 3000, isActive: true }],
    ...overrides,
  });
  return doc;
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
  resetRateLimitBuckets();
  tax = await seedTaxonomy();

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

/* ==================================================================
 *  1 — The dupe reaches the storefront
 * ================================================================== */

describe('The dupe reaches the storefront', () => {
  it('is returned by the public product detail endpoint', async () => {
    await seedDupeProduct({ dupeOf: 'Bleu de Chanel' });

    const res = await request(app)
      .get('/api/public/products/midnight-blue')
      .expect(200);

    expect(res.body?.data?.dupeOf).toBe('Bleu de Chanel');
  });

  it('is returned by the public product list endpoint', async () => {
    await seedDupeProduct({ dupeOf: 'Bleu de Chanel' });

    const res = await request(app).get('/api/public/products').expect(200);

    expect(res.body?.data?.results?.[0]?.dupeOf).toBe('Bleu de Chanel');
  });

  it('is EMPTY when the product is not a duplicate', async () => {
    /* The backwards-compatibility contract: an existing product renders
     * exactly as before, so the field must be an empty string rather than
     * missing from the payload. */
    await seedDupeProduct();

    const res = await request(app)
      .get('/api/public/products/midnight-blue')
      .expect(200);

    expect(res.body?.data?.dupeOf).toBe('');
  });

  it('is trimmed before it is stored', async () => {
    const doc = await seedDupeProduct({ dupeOf: '  Bleu de Chanel  ' });

    const stored = await Product.findById(doc._id).lean().exec();
    expect(stored?.dupeOf).toBe('Bleu de Chanel');
  });
});

/* ==================================================================
 *  2 — The admin gates
 * ================================================================== */

describe('The admin can save a dupe', () => {
  const createBody = (dupeOf: string) => ({
    name: 'Midnight Blue',
    slug: 'midnight-blue',
    brand: String(tax.brands.Dior),
    description: 'A cool, woody fragrance.',
    dupeOf,
    variants: [{ size: '10ml', price: 3000, isActive: true }],
  });

  it('accepts the field on CREATE — the strict Zod schema does not 400', async () => {
    const res = await request(app)
      .post('/api/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(createBody('Bleu de Chanel'))
      .expect(201);

    expect(res.body?.data?.dupeOf).toBe('Bleu de Chanel');

    const stored = await Product.findOne({ slug: 'midnight-blue' })
      .lean()
      .exec();
    expect(stored?.dupeOf).toBe('Bleu de Chanel');
  });

  it('accepts an EMPTY dupe — a blank box saves cleanly', async () => {
    const res = await request(app)
      .post('/api/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(createBody(''))
      .expect(201);

    expect(res.body?.data?.dupeOf).toBe('');
  });

  it('rejects a dupe longer than 120 characters', async () => {
    await request(app)
      .post('/api/products')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(createBody('x'.repeat(121)))
      .expect(400);
  });

  it('persists the field on UPDATE — the writable whitelist keeps it', async () => {
    const doc = await seedDupeProduct({ dupeOf: 'Bleu de Chanel' });

    const res = await request(app)
      .put(`/api/products/${doc._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ dupeOf: 'Bleu de Parfum' })
      .expect(200);

    expect(res.body?.data?.dupeOf).toBe('Bleu de Parfum');

    const stored = await Product.findById(doc._id).lean().exec();
    expect(stored?.dupeOf).toBe('Bleu de Parfum');
  });

  it('keeps the dupe in the admin-facing shape — the Edit form does not blank it', async () => {
    /* `toPublicProduct()` maps field by field. If it dropped `dupeOf`, the
     * admin Edit form would load an empty box and the next save would
     * wipe the value — data loss that looks like the feature not working. */
    const doc = await seedDupeProduct({ dupeOf: 'Bleu de Chanel' });

    const res = await request(app)
      .get(`/api/products/${doc._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(res.body?.data?.dupeOf).toBe('Bleu de Chanel');
  });

  it('carries the dupe through a full Edit round-trip', async () => {
    /* Load the product as the Edit form would, then save it back unchanged
     * apart from the dupe. The dupe must survive. */
    const doc = await seedDupeProduct({ dupeOf: 'Bleu de Chanel' });

    const loaded = await request(app)
      .get(`/api/products/${doc._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const form = loaded.body?.data;

    await request(app)
      .put(`/api/products/${doc._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: form.name,
        slug: form.slug,
        brand: form.brand?.id ?? form.brand?._id,
        description: form.description,
        dupeOf: form.dupeOf,
        variants: form.variants,
        notes: form.notes,
        faqs: form.faqs,
      })
      .expect(200);

    const stored = await Product.findById(doc._id).lean().exec();
    expect(stored?.dupeOf).toBe('Bleu de Chanel');
  });
});

/* ==================================================================
 *  3 — It is a plain name, never a relation
 * ================================================================== */

describe('The dupe is a plain name, not a relation', () => {
  it('stores no reference to another product', async () => {
    const other = await seedDupeProduct({
      name: 'The Original',
      slug: 'the-original',
    });

    const doc = await seedDupeProduct({ dupeOf: 'The Original' });

    const stored = await Product.findById(doc._id).lean().exec();
    expect(stored?.dupeOf).toBe('The Original');

    /* The referenced product is untouched — nothing was linked, and
     * nothing about it changed. */
    const original = await Product.findById(other._id).lean().exec();
    expect(original?.dupeOf).toBe('');
    expect(
      (stored as unknown as Record<string, unknown>).dupeOfProduct
    ).toBeUndefined();
  });

  it('is not resolved to a product by the storefront', async () => {
    /* A dupe name that happens to match a real slug still comes through
     * as plain text — the public payload carries the string, and the
     * storefront renders it without a link. */
    await seedDupeProduct({
      name: 'The Original',
      slug: 'the-original',
    });
    await seedDupeProduct({ dupeOf: 'the-original' });

    const res = await request(app)
      .get('/api/public/products/midnight-blue')
      .expect(200);

    expect(res.body?.data?.dupeOf).toBe('the-original');
    expect(res.body?.data?.dupeOfId).toBeUndefined();
  });

  it('has no ObjectId in the stored value', async () => {
    const doc = await seedDupeProduct({ dupeOf: 'Bleu de Chanel' });

    const stored = await Product.findById(doc._id).lean().exec();
    expect(mongoose.Types.ObjectId.isValid(String(stored?.dupeOf))).toBe(false);
  });
});
