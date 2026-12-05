import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Application } from 'express';
import mongoose from 'mongoose';
import { createApp } from '../app';
import {
  connectTestDb,
  disconnectTestDb,
  clearTestDb,
  seedAtomizers,
  seedTaxonomy,
  seedProducts,
  seedInventory,
  line,
  extractPdfText,
  type TaxonomyFixture,
} from './harness';
import { signToken } from '../utils/jwt';
import { User } from '../modules/user/user.model';
import { Settings } from '../modules/settings/settings.model';
import { Order } from '../modules/order/order.model';
import { ShippingOption } from '../modules/shippingOption/shippingOption.model';
import { ensureDefaultShippingOptions } from '../modules/shippingOption/shippingOption.service';
import { Atomizer } from '../modules/atomizer/atomizer.model';
import { resetRateLimitBuckets } from '../middleware/rateLimiter';

/**
 * THE THREE NEW FEATURES.
 * ========================
 *
 *   1. ADMIN-MANAGED TERMS OF SERVICE AND PRIVACY POLICY — the
 *      documents live in Settings, and the storefront reads them
 *      dynamically.
 *
 *   2. DYNAMIC SHIPPING OPTIONS — the admin owns an unbounded list of
 *      delivery options; the storefront shows the active ones; the
 *      SERVER charges the price; and a placed order freezes the option
 *      it was priced on.
 *
 *   3. THE SELECTED ATOMIZER IS VISIBLE — to the customer, to the
 *      admin, and on the PDF invoice.
 *
 * The shipping tests are the load-bearing ones: they cover the trusted
 * price, the inactive-option rejection, and the snapshot that keeps a
 * historical order intact when the admin later edits or deletes the
 * option it used.
 */

let app: Application;
let tax: TaxonomyFixture;
let productId: mongoose.Types.ObjectId;
let adminToken: string;

const GUEST_INFO = {
  name: 'Guest Shopper',
  phone: '01799999999',
  email: 'guest@example.com',
  label: 'Home',
  district: 'Chattogram',
  area: 'Gulshan',
  address: 'House 9, Road 9, Block C',
};

const SHIPPING = {
  label: 'Home',
  district: 'Chattogram',
  area: 'Chulal',
  address: 'House 12, Road 7',
};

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
  await seedAtomizers();

  const ids = await seedProducts(tax, [
    { name: 'Sauvage', brand: tax.brands.Dior, prices: [500] },
  ]);
  productId = ids.Sauvage;

  await seedInventory([
    { product: productId, productName: 'Sauvage', remainingMl: 500 },
  ]);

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
 *  1 — Terms of Service and Privacy Policy are STATIC
 * ================================================================== */

/**
 * The legal documents are NOT admin-managed any more — they live in
 * the frontend code (`src/content/legal-documents.ts`) and are shipped
 * with the app.
 *
 * These tests pin the CONSEQUENCE of that move on the backend: the
 * settings document no longer carries the documents, the public
 * settings no longer expose them, and a request that tries to set
 * them is REJECTED rather than silently accepted.
 *
 * That last part is the important one. The settings write path is
 * `.strict()`, so a client that still sends `termsOfService` (an old
 * frontend bundle, a stale tab) gets a 400 — it cannot write a field
 * the server does not know about.
 */
describe('The legal documents are static, not stored', () => {
  it('does not store the documents on the settings document', async () => {
    await request(app)
      .put('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        storeName: 'First Sniffer',
        footerBlurb: 'Authentic decants.',
      })
      .expect(200);

    const stored = await Settings.findById('global').lean().exec();
    /* The fields are gone from the schema, so they are read through a
     * loose cast — the point of the assertion is that they are absent. */
    const loose = stored as Record<string, unknown> | null;
    expect(loose?.termsOfService).toBeUndefined();
    expect(loose?.privacyPolicy).toBeUndefined();
  });

  it('does not expose them to the storefront', async () => {
    const res = await request(app).get('/api/public/settings').expect(200);

    expect(res.body?.data?.legal).toBeUndefined();
    expect(res.body?.data?.termsOfService).toBeUndefined();
    expect(res.body?.data?.privacyPolicy).toBeUndefined();
  });

  it('REJECTS a request that tries to write them', async () => {
    const res = await request(app)
      .put('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ termsOfService: 'you agreed to this, legally' });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/validation failed/i);
  });

  it('still serves the rest of the settings normally', async () => {
    await request(app)
      .put('/api/settings')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ footerBlurb: 'Authentic luxury perfume decants.' })
      .expect(200);

    const publicRes = await request(app).get('/api/public/settings').expect(200);
    expect(publicRes.body?.data?.footer?.blurb).toBe(
      'Authentic luxury perfume decants.'
    );
  });
});

/* ==================================================================
 *  2 — Dynamic shipping options
 * ================================================================== */

describe('Admin-managed shipping options — CRUD', () => {
  it('creates an option and returns it to the admin', async () => {
    const res = await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Express Delivery',
        price: 180,
        description: 'Next-day, inside Dhaka only',
        displayOrder: 0,
        isActive: true,
      });

    expect(res.status).toBe(201);
    expect(res.body?.data?.name).toBe('Express Delivery');
    expect(res.body?.data?.price).toBe(180);
    expect(res.body?.data?.isActive).toBe(true);
  });

  it('creates SEVERAL options — the list is unbounded, not a fixed pair', async () => {
    for (const [name, price] of [
      ['Standard', 60],
      ['Express', 120],
      ['Free Pickup', 0],
    ] as const) {
      await request(app)
        .post('/api/shipping-options')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name, price })
        .expect(201);
    }

    const res = await request(app)
      .get('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(res.body?.data).toHaveLength(3);
  });

  it('edits an option', async () => {
    const created = await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Standard', price: 60 })
      .expect(201);
    const id = created.body?.data?.id;

    const res = await request(app)
      .put(`/api/shipping-options/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ price: 90, name: 'Standard Delivery' })
      .expect(200);

    expect(res.body?.data?.price).toBe(90);
    expect(res.body?.data?.name).toBe('Standard Delivery');

    const stored = await ShippingOption.findById(id).lean().exec();
    expect(stored?.price).toBe(90);
  });

  it('deletes an option', async () => {
    const created = await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Temporary', price: 10 })
      .expect(201);
    const id = created.body?.data?.id;

    await request(app)
      .delete(`/api/shipping-options/${id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(await ShippingOption.findById(id).lean().exec()).toBeNull();
  });

  it('validates the name and the price', async () => {
    await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'x', price: 10 })
      .expect(400);

    await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'A valid name', price: -5 })
      .expect(400);
  });

  it('refuses a duplicate name (case-insensitively)', async () => {
    await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Standard', price: 60 })
      .expect(201);

    const res = await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'standard', price: 60 })
      .expect(400);

    expect(JSON.stringify(res.body)).toMatch(/already exists/i);
  });

  it('is admin-only — a customer cannot manage the list', async () => {
    await request(app).get('/api/shipping-options').expect(401);
    await request(app)
      .post('/api/shipping-options')
      .send({ name: 'Sneaky', price: 0 })
      .expect(401);
  });
});

describe('The storefront sees the ACTIVE options only', () => {
  it('seeds the two legacy zones so the store keeps working', async () => {
    const res = await request(app).get('/api/public/shipping-options').expect(200);
    const names = (res.body?.data ?? []).map((o: { name: string }) => o.name);

    expect(names).toContain('Inside Chattogram');
    expect(names).toContain('Outside Chattogram');
  });

  it('never returns an inactive option', async () => {
    await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Hidden Option', price: 50, isActive: false })
      .expect(201);

    const res = await request(app).get('/api/public/shipping-options').expect(200);
    const names = (res.body?.data ?? []).map((o: { name: string }) => o.name);

    expect(names).not.toContain('Hidden Option');
  });

  it('returns the name, the price and the description', async () => {
    await ShippingOption.deleteMany({});
    await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Express',
        price: 150,
        description: 'Next-day delivery',
        displayOrder: 0,
      })
      .expect(201);

    const res = await request(app).get('/api/public/shipping-options').expect(200);
    const option = (res.body?.data ?? [])[0];

    expect(option.name).toBe('Express');
    expect(option.price).toBe(150);
    expect(option.description).toBe('Next-day delivery');
  });
});

describe('The server charges the price — the client never sends one', () => {
  it('prices the order from the DATABASE option', async () => {
    await ShippingOption.deleteMany({});
    const created = await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Standard', price: 75 })
      .expect(201);
    const optionId = created.body?.data?.id;

    const res = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [line(String(productId), '10ml', 1)],
        shippingOptionId: optionId,
      })
      .expect(200);

    expect(res.body?.data?.shippingCharge).toBe(75);
  });

  it('ignores a price sent by the client', async () => {
    await ShippingOption.deleteMany({});
    const created = await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Standard', price: 75 })
      .expect(201);
    const optionId = created.body?.data?.id;

    /* A tampered client trying to buy delivery for ৳1.
     *
     * The request schema is `.strict()`, so the unknown price fields are
     * REJECTED outright rather than silently ignored. That is a stronger
     * guarantee than "ignore them" — the client cannot even get a quote
     * back for a price it invented, so it cannot learn that the server
     * accepted the tamper. Either way the customer is charged the
     * DATABASE price and nothing else. */
    const res = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [line(String(productId), '10ml', 1)],
        shippingOptionId: optionId,
        shippingCharge: 1,
        shippingPrice: 1,
        price: 1,
      })
      .expect(400);

    expect(JSON.stringify(res.body)).toMatch(/validation failed/i);

    /* And the option itself is still priced from the database — a clean
     * request for the same option costs ৳75, not ৳1. */
    const clean = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [line(String(productId), '10ml', 1)],
        shippingOptionId: optionId,
      })
      .expect(200);

    expect(clean.body?.data?.shippingCharge).toBe(75);
  });

  it('rejects an INACTIVE option instead of quietly pricing it', async () => {
    await ShippingOption.deleteMany({});
    const created = await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Retired', price: 40, isActive: false })
      .expect(201);
    const optionId = created.body?.data?.id;

    const res = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [line(String(productId), '10ml', 1)],
        shippingOptionId: optionId,
      })
      .expect(400);

    expect(JSON.stringify(res.body)).toMatch(/no longer available/i);
  });

  it('rejects an unknown option id', async () => {
    const res = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [line(String(productId), '10ml', 1)],
        shippingOptionId: String(new mongoose.Types.ObjectId()),
      })
      .expect(400);

    expect(JSON.stringify(res.body)).toMatch(/delivery option/i);
  });
});

describe('A placed order FREEZES the option it was priced on', () => {
  it('stores the option name, description and price on the order', async () => {
    await ShippingOption.deleteMany({});
    const created = await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Express',
        price: 150,
        description: 'Next-day delivery',
      })
      .expect(201);
    const optionId = created.body?.data?.id;

    const res = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        shippingOptionId: optionId,
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);

    expect(res.body?.data?.shippingSnapshot?.name).toBe('Express');
    expect(res.body?.data?.shippingSnapshot?.price).toBe(150);
    expect(res.body?.data?.shippingSnapshot?.description).toBe('Next-day delivery');
    expect(res.body?.data?.shippingCharge).toBe(150);
  });

  it('keeps the original price when the admin LATER re-prices the option', async () => {
    await ShippingOption.deleteMany({});
    const created = await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Express', price: 150 })
      .expect(201);
    const optionId = created.body?.data?.id;

    await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        shippingOptionId: optionId,
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);

    /* The admin raises the price AFTER the customer placed the order. */
    await request(app)
      .put(`/api/shipping-options/${optionId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ price: 400, name: 'Express Delivery' })
      .expect(200);

    const order = await Order.findOne({}).lean().exec();
    expect(order?.shippingSnapshot?.price).toBe(150);
    expect(order?.shippingSnapshot?.name).toBe('Express');
    expect(order?.shippingCharge).toBe(150);
  });

  it('keeps the original price when the admin LATER DELETES the option', async () => {
    await ShippingOption.deleteMany({});
    const created = await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Temporary', price: 65 })
      .expect(201);
    const optionId = created.body?.data?.id;

    await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        shippingOptionId: optionId,
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);

    await request(app)
      .delete(`/api/shipping-options/${optionId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const order = await Order.findOne({}).lean().exec();
    expect(order?.shippingSnapshot?.price).toBe(65);
    expect(order?.shippingSnapshot?.name).toBe('Temporary');
    expect(order?.shippingCharge).toBe(65);
  });
});

describe('The legacy zone still works (backwards compatibility)', () => {
  it('accepts a body with only `shippingZone`', async () => {
    const res = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [line(String(productId), '10ml', 1)],
        shippingZone: 'inside-ctg',
      })
      .expect(200);

    expect(res.body?.data?.shippingCharge).toBe(60);
  });

  it('prefers the option id over the legacy zone when both are sent', async () => {
    await ShippingOption.deleteMany({});
    const created = await request(app)
      .post('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Express', price: 200 })
      .expect(201);
    const optionId = created.body?.data?.id;

    const res = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [line(String(productId), '10ml', 1)],
        shippingOptionId: optionId,
        shippingZone: 'inside-ctg',
      })
      .expect(200);

    expect(res.body?.data?.shippingCharge).toBe(200);
  });
});

/* ==================================================================
 *  3 — The selected atomizer is visible
 * ================================================================== */

describe('The selected atomizer on the order', () => {
  it('is returned to the customer with its name, size and add-on', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);

    const atomizer = res.body?.data?.items?.[0]?.atomizer;
    expect(atomizer).toBeTruthy();
    expect(atomizer.name).toBe('Test Universal Atomizer');
    expect(atomizer.size).toBe('10');
    expect(atomizer.additionalPrice).toBe(30);
  });

  it('is FROZEN — renaming the atomizer later does not rewrite the order', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);

    const orderId = res.body?.data?.id;

    await Atomizer.updateMany(
      {},
      { $set: { name: 'Renamed Bottle', 'sizes.$[s].additionalPrice': 999 } },
      { arrayFilters: [{ 's.size': '10' }] }
    );

    const stored = await Order.findById(orderId).lean().exec();
    expect(stored?.items?.[0]?.atomizer?.name).toBe('Test Universal Atomizer');
    expect(stored?.items?.[0]?.atomizer?.additionalPrice).toBe(30);
  });

  it('shows the same information in the ADMIN order view', async () => {
    const created = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);
    const orderId = created.body?.data?.id;

    const res = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const atomizer = res.body?.data?.items?.[0]?.atomizer;
    expect(atomizer?.name).toBe('Test Universal Atomizer');
    expect(atomizer?.size).toBe('10');
    expect(atomizer?.additionalPrice).toBe(30);
  });

  it('appears on the PDF invoice', async () => {
    const created = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);
    const orderId = created.body?.data?.id;

    /* A guest order carries a public token, and the by-number invoice
     * route deliberately refuses to serve an order that has one (the
     * order number is sequential, so it would be an enumeration hole).
     * The token route is the storefront's real path. */
    const adminView = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const token = adminView.body?.data?.publicToken;
    expect(token).toBeTruthy();

    const res = await request(app)
      .get(`/api/public/orders/track/${token}/invoice`)
      .expect(200);

    expect(res.headers['content-type']).toContain('application/pdf');
    const pdf = res.body as Buffer;
    expect(pdf.length).toBeGreaterThan(500);
    /* pdfkit compresses the page content, so the bottle's name has to be
     * read out of the DECODED content stream. */
    const text = extractPdfText(pdf);
    expect(text).toContain('Test Universal Atomizer');
    expect(text).toContain('Bottle:');
  });
});

/* ==================================================================
 *  4 — The seeding contract
 * ================================================================== */

/**
 * The default delivery options are seeded ONCE — but "once" has to be
 * recorded in the DATABASE, not in a module variable, because the
 * database can be emptied underneath the app (a fresh install, a
 * restore from a dump, a truncated test database) and the store must
 * not end up with no delivery options at all.
 *
 * A hidden marker row satisfies both halves of that:
 *
 *   - The admin deletes every VISIBLE option → the marker survives →
 *     the defaults do NOT come back. The admin's choice is respected.
 *
 *   - The whole collection is emptied → the marker goes with it → the
 *     defaults are seeded again, because the store genuinely has no
 *     delivery options.
 */
describe('The default shipping options are seeded exactly once', () => {
  it('seeds the two defaults on a fresh, empty collection', async () => {
    await ShippingOption.deleteMany({});
    await ensureDefaultShippingOptions();

    const visible = await ShippingOption.find({
      isSeedMarker: { $ne: true },
    })
      .sort({ displayOrder: 1 })
      .lean();

    expect(visible).toHaveLength(2);
    expect(visible[0]?.name).toBe('Inside Chattogram');
    expect(visible[0]?.price).toBe(60);
    expect(visible[1]?.name).toBe('Outside Chattogram');
    expect(visible[1]?.price).toBe(120);
  });

  it('does NOT bring the defaults back after the admin deletes them all', async () => {
    await ShippingOption.deleteMany({});
    await ensureDefaultShippingOptions();

    /* The admin empties the list on purpose. */
    await ShippingOption.deleteMany({ isSeedMarker: { $ne: true } });

    /* A later boot must respect that. */
    await ensureDefaultShippingOptions();

    const visible = await ShippingOption.find({
      isSeedMarker: { $ne: true },
    }).lean();
    expect(visible).toHaveLength(0);
  });

  it('seeds them again when the whole collection is wiped', async () => {
    await ShippingOption.deleteMany({});
    await ensureDefaultShippingOptions();
    /* A fresh install / a restore — the marker goes with everything else. */
    await ShippingOption.deleteMany({});
    await ensureDefaultShippingOptions();

    const visible = await ShippingOption.find({
      isSeedMarker: { $ne: true },
    }).lean();
    expect(visible).toHaveLength(2);
  });

  it('does NOT duplicate the defaults when the admin created options by hand first', async () => {
    await ShippingOption.deleteMany({});
    await ShippingOption.create({
      name: 'Express Delivery',
      price: 200,
      description: 'Next day',
      isActive: true,
      displayOrder: 0,
    });

    await ensureDefaultShippingOptions();

    const visible = await ShippingOption.find({
      isSeedMarker: { $ne: true },
    }).lean();
    expect(visible).toHaveLength(1);
    expect(visible[0]?.name).toBe('Express Delivery');
  });

  it('keeps the marker out of EVERY listing — admin and storefront alike', async () => {
    await ShippingOption.deleteMany({});
    await ensureDefaultShippingOptions();

    const admin = await request(app)
      .get('/api/shipping-options')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(admin.body?.data).toHaveLength(2);
    expect(
      admin.body?.data?.some((o: { name: string }) => o.name === '__seeded__')
    ).toBe(false);

    const storefront = await request(app)
      .get('/api/public/shipping-options')
      .expect(200);
    expect(storefront.body?.data).toHaveLength(2);
    expect(
      storefront.body?.data?.some(
        (o: { name: string }) => o.name === '__seeded__'
      )
    ).toBe(false);
  });

  it('refuses to delete the marker, and refuses to price it', async () => {
    await ShippingOption.deleteMany({});
    await ensureDefaultShippingOptions();

    const marker = await ShippingOption.findOne({ isSeedMarker: true }).lean();
    expect(marker).toBeTruthy();

    /* It is not a delivery option, so it cannot be deleted as one. */
    await request(app)
      .delete(`/api/shipping-options/${marker?._id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(404);

    /* Nor can it be fetched or priced by id. It is not a delivery
     * option at all, so it is reported as "choose a delivery option"
     * rather than as an inactive one — the marker must never leak into
     * the customer's checkout. */
    const res = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [line(String(productId), '10ml', 1)],
        shippingOptionId: String(marker?._id),
      })
      .expect(400);
    expect(JSON.stringify(res.body)).toMatch(/choose a delivery option/i);
    expect(JSON.stringify(res.body)).not.toMatch(/seeded/i);
  });
});
