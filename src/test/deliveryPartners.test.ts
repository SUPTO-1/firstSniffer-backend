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
import { Order } from '../modules/order/order.model';
import { resetRateLimitBuckets } from '../middleware/rateLimiter';

/**
 * THE DELIVERY PARTNER SELECTION
 * =============================
 *
 * The customer picks WHO carries the parcel at checkout — CarryBee or
 * Pathao — and that choice travels with the order, is visible to the
 * admin, is visible to the customer, and appears on the invoice.
 *
 * THE PARTNERS ARE STATIC
 * -----------------------
 * They live in the backend's CODE, not in the database, and there is no
 * admin screen for them. These tests pin the consequence of that: the
 * public endpoint publishes exactly the two partners, and the DATABASE
 * holds no partner collection at all.
 *
 * WHAT THESE TESTS ARE ACTUALLY ABOUT
 * -----------------------------------
 * The interesting property is the TRUST BOUNDARY. The client sends
 * only an id; the server resolves the courier's NAME from the static
 * list. A tampered request cannot invent a courier, and an unknown id
 * is rejected rather than silently ignored.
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
 *  1 — The partners are STATIC
 * ================================================================== */

describe('The delivery partners are static, not stored', () => {
  it('publishes exactly the two partners, in order', async () => {
    const res = await request(app).get('/api/public/delivery-partners').expect(200);

    const partners = res.body?.data ?? [];
    expect(partners).toHaveLength(2);
    expect(partners[0]?.id).toBe('carrybee');
    expect(partners[0]?.name).toBe('CarryBee');
    expect(partners[0]?.isRecommended).toBe(true);
    expect(partners[1]?.id).toBe('pathao');
    expect(partners[1]?.name).toBe('Pathao');
    expect(partners[1]?.isRecommended).toBe(false);
  });

  it('gives each partner a tagline and a description', async () => {
    const res = await request(app).get('/api/public/delivery-partners').expect(200);

    for (const partner of res.body?.data ?? []) {
      expect(partner.tagline).toBeTruthy();
      expect(partner.description).toBeTruthy();
    }
  });

  it('has NO admin CRUD — the list cannot be edited at runtime', async () => {
    /* There is no admin route for delivery partners. A POST to the
     * plausible-looking path must not create anything. */
    await request(app)
      .post('/api/delivery-partners')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Sneaky Courier', id: 'sneaky' })
      .expect(404);

    await request(app)
      .put('/api/delivery-partners/carrybee')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Renamed' })
      .expect(404);

    await request(app)
      .delete('/api/delivery-partners/carrybee')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(404);

    /* And the published list is unchanged. */
    const res = await request(app).get('/api/public/delivery-partners').expect(200);
    expect(res.body?.data).toHaveLength(2);
  });

  it('stores nothing in the database — there is no partner collection', async () => {
    const collections = await mongoose.connection.db
      ?.listCollections({}, { nameOnly: true })
      .toArray();

    const names = (collections ?? []).map((c) => c.name);
    expect(names).not.toContain('deliverypartners');
  });
});

/* ==================================================================
 *  2 — The choice travels with the order
 * ================================================================== */

describe('The chosen delivery partner is recorded on the order', () => {
  it('stores the partner the customer chose', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        deliveryPartnerId: 'pathao',
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);

    expect(res.body?.data?.deliveryPartnerSnapshot?.id).toBe('pathao');
    expect(res.body?.data?.deliveryPartnerSnapshot?.name).toBe('Pathao');
    expect(res.body?.data?.deliveryPartnerSnapshot?.isRecommended).toBe(false);
  });

  it('stores the RECOMMENDED partner when the customer chose it', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        deliveryPartnerId: 'carrybee',
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);

    expect(res.body?.data?.deliveryPartnerSnapshot?.id).toBe('carrybee');
    expect(res.body?.data?.deliveryPartnerSnapshot?.name).toBe('CarryBee');
    expect(res.body?.data?.deliveryPartnerSnapshot?.isRecommended).toBe(true);
  });

  it('defaults to the recommended partner when none is sent', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);

    expect(res.body?.data?.deliveryPartnerSnapshot?.id).toBe('carrybee');
    expect(res.body?.data?.deliveryPartnerSnapshot?.name).toBe('CarryBee');
  });

  it('never changes the PRICE — the partner carries no cost', async () => {
    const withPartner = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [line(String(productId), '10ml', 1)],
        deliveryPartnerId: 'carrybee',
      })
      .expect(200);

    const withOther = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [line(String(productId), '10ml', 1)],
        deliveryPartnerId: 'pathao',
      })
      .expect(200);

    expect(withPartner.body?.data?.total).toBe(withOther.body?.data?.total);
    expect(withPartner.body?.data?.shippingCharge).toBe(
      withOther.body?.data?.shippingCharge
    );
  });
});

/* ==================================================================
 *  3 — The trust boundary
 * ================================================================== */

describe('The client cannot invent a courier', () => {
  it('REJECTS an unknown partner id instead of ignoring it', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        deliveryPartnerId: 'totally-made-up-courier',
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(400);

    /* The Zod enum rejects it before the service ever sees it, and the
     * message names the field. */
    expect(JSON.stringify(res.body)).toMatch(/deliveryPartnerId/i);
    expect(JSON.stringify(res.body)).toMatch(/carrybee/i);
    expect(JSON.stringify(res.body)).toMatch(/pathao/i);
  });

  it('REJECTS a partner NAME sent by the client', async () => {
    /* The client is not allowed to state the courier — only an id. The
     * schema is `.strict()`, so an unknown key is refused outright. */
    const res = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        deliveryPartnerName: 'Royal Mail',
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(400);

    expect(JSON.stringify(res.body)).toMatch(/validation failed/i);
  });

  it('resolves the NAME on the server, so the order cannot carry a lie', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        deliveryPartnerId: 'carrybee',
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);

    /* The client said only `carrybee`; the NAME came from the server's
     * own list. A courier name the client did not choose cannot appear. */
    expect(res.body?.data?.deliveryPartnerSnapshot?.name).toBe('CarryBee');
    expect(res.body?.data?.deliveryPartnerSnapshot?.tagline).toBe(
      'Our Preferred Delivery Partner'
    );
  });
});

/* ==================================================================
 *  4 — The admin sees it, the customer sees it, the invoice shows it
 * ================================================================== */

describe('The delivery partner is visible everywhere', () => {
  it('is returned to the customer on their own order', async () => {
    const created = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        deliveryPartnerId: 'pathao',
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);
    const orderId = created.body?.data?.id;
    const token = created.body?.data?.publicToken;

    const tracked = await request(app)
      .get(`/api/public/orders/track/${token}`)
      .expect(200);
    expect(tracked.body?.data?.deliveryPartnerSnapshot?.name).toBe('Pathao');

    /* And in the admin's order view. */
    const adminView = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(adminView.body?.data?.deliveryPartnerSnapshot?.name).toBe('Pathao');
    expect(adminView.body?.data?.deliveryPartnerSnapshot?.tagline).toBe(
      'Alternative Delivery Partner'
    );
  });

  it('appears on the PDF invoice', async () => {
    const created = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        deliveryPartnerId: 'carrybee',
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);
    const token = created.body?.data?.publicToken;

    const res = await request(app)
      .get(`/api/public/orders/track/${token}/invoice`)
      .expect(200);

    expect(res.headers['content-type']).toContain('application/pdf');
    const text = extractPdfText(res.body as Buffer);
    expect(text).toContain('Delivery partner:');
    expect(text).toContain('CarryBee');
  });

  it('is stored as a SNAPSHOT — later changes cannot rewrite it', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        items: [line(String(productId), '10ml', 1)],
        deliveryPartnerId: 'pathao',
        guestInfo: GUEST_INFO,
        shippingAddress: SHIPPING,
        orderSource: 'online',
      })
      .expect(201);
    const orderId = res.body?.data?.id;

    /* The list is static, so a "later change" is a code change — but the
     * stored order must not be rewritten by anything at runtime. The
     * assertion is that the frozen name is what was on the order. */
    const stored = await Order.findById(orderId).lean().exec();
    expect(stored?.deliveryPartnerSnapshot?.name).toBe('Pathao');
    expect(stored?.deliveryPartnerSnapshot?.id).toBe('pathao');
  });
});
