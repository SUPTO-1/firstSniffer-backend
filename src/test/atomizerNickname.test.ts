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
import { Order } from '../modules/order/order.model';
import { Atomizer } from '../modules/atomizer/atomizer.model';
import { User } from '../modules/user/user.model';
import { signToken } from '../utils/jwt';
import { resetRateLimitBuckets } from '../middleware/rateLimiter';

/**
 * THE BOTTLE'S NAME — FREE TEXT THE CUSTOMER TYPES AT CHECKOUT.
 * ==========================================================
 *
 * A customer can name the bottle their decant ships in — "Rahim's Hawas",
 * "Groom's Oud". The name is OPTIONAL, and it is personal to that one
 * order.
 *
 * WHERE IT LIVES
 *
 * On the ORDER LINE, never on the `Atomizer` catalogue. The catalogue is a
 * list of physical bottles the store sells; a nickname belongs to one
 * customer's one order, so storing it on the catalogue would mean one
 * customer's private name appearing on every other customer's bottle.
 *
 * WHAT THIS FILE PROVES
 *
 *   1. The name is ACCEPTED and stored on the order line.
 *   2. It comes back on the order the ADMIN reads.
 *   3. It is OPTIONAL — an order with no name still works.
 *   4. It never touches the `Atomizer` document.
 *   5. It is BOUNDED — an over-long name is rejected, not silently cut.
 */

let app: Application;
let tax: TaxonomyFixture;
let productId: mongoose.Types.ObjectId;
let atomizerId: string;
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
  /* The order endpoint is rate-limited per IP, and this file places
   * several orders. Without this the later tests get a 429 instead of the
   * status they are asserting. */
  resetRateLimitBuckets();
  tax = await seedTaxonomy();
  const atoms = await seedAtomizers();
  atomizerId = String(atoms.universal);

  const ids = await seedProducts(tax, [
    { name: 'Sauvage', brand: tax.brands.Dior, prices: [500] },
  ]);
  productId = ids.Sauvage;

  await seedInventory([
    { product: productId, productName: 'Sauvage', remainingMl: 200 },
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

function orderBody(overrides: Record<string, unknown> = {}) {
  return {
    items: [line(String(productId), '10ml', 1)],
    shippingZone: 'inside-ctg',
    guestInfo: GUEST_INFO,
    shippingAddress: SHIPPING,
    ...overrides,
  };
}

/** The order line as the ADMIN reads it, straight from the database. */
async function storedLine() {
  const order = await Order.findOne().lean().exec();
  return order?.items?.[0] as unknown as {
    atomizer?: { name: string; size: string; nickname?: string };
  };
}

describe('POST /api/orders — the bottle name is accepted and stored on the line', () => {
  it('keeps the name the customer typed', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          {
            ...line(String(productId), '10ml', 1),
            atomizerNickname: "Rahim's Hawas",
          },
        ],
      })
      .expect(201);

    expect(res.body.data.items[0].atomizer.nickname).toBe("Rahim's Hawas");

    const item = await storedLine();
    expect(item.atomizer?.nickname).toBe("Rahim's Hawas");
  });

  it('trims the name so a stray space never shows on the invoice', async () => {
    await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          {
            ...line(String(productId), '10ml', 1),
            atomizerNickname: '  Groom’s Oud  ',
          },
        ],
      })
      .expect(201);

    const item = await storedLine();
    expect(item.atomizer?.nickname).toBe('Groom’s Oud');
  });

  it('gives EACH LINE its own name', async () => {
    /* Two bottles in one order, named differently — a customer ordering
     * two decants for two people names each one. */
    const other = await seedProducts(tax, [
      { name: 'Bleu de Chanel', brand: tax.brands.Chanel, prices: [600] },
    ]);
    const otherId = other['Bleu de Chanel'];
    await seedInventory([
      { product: otherId, productName: 'Bleu', remainingMl: 200 },
    ]);

    await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          {
            ...line(String(productId), '10ml', 1),
            atomizerNickname: 'Rahim’s Hawas',
          },
          {
            ...line(String(otherId), '10ml', 1),
            atomizerNickname: 'Groom’s Oud',
          },
        ],
      })
      .expect(201);

    const order = await Order.findOne().lean().exec();
    const names = (order?.items ?? []).map(
      (i) =>
        (i as unknown as { atomizer?: { nickname?: string } }).atomizer?.nickname
    );
    expect(names).toContain('Rahim’s Hawas');
    expect(names).toContain('Groom’s Oud');
  });
});

describe('The bottle name is OPTIONAL', () => {
  it('accepts an order with no name at all', async () => {
    await request(app).post('/api/orders').send(orderBody()).expect(201);

    const item = await storedLine();
    /* Stored as an empty string, which the UI reads as "no nickname". */
    expect(item.atomizer?.nickname ?? '').toBe('');
  });

  it('treats an empty string as no name', async () => {
    await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          { ...line(String(productId), '10ml', 1), atomizerNickname: '' },
        ],
      })
      .expect(201);

    const item = await storedLine();
    expect(item.atomizer?.nickname ?? '').toBe('');
  });

  it('does NOT change the price — the name is not a priced add-on', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          {
            ...line(String(productId), '10ml', 1),
            atomizerNickname: 'Rahim’s Hawas',
          },
        ],
      })
      .expect(201);

    /* 500 (fragrance) + 30 (bottle) — the same as an unnamed order. */
    expect(res.body.data.subtotal).toBe(530);
    expect(res.body.data.items[0].unitPrice).toBe(530);
  });
});

describe('The bottle name never touches the ATOMIZER CATALOGUE', () => {
  it('leaves the Atomizer document exactly as it was', async () => {
    await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          {
            ...line(String(productId), '10ml', 1),
            atomizerNickname: 'Rahim’s Hawas',
          },
        ],
      })
      .expect(201);

    /* One customer's private name must not leak onto the bottle every
     * other customer buys. */
    const atomizer = await Atomizer.findById(atomizerId).lean().exec();
    expect(atomizer).toBeTruthy();
    expect(
      (atomizer as unknown as { nickname?: string }).nickname
    ).toBeUndefined();
    expect(Object.keys(atomizer ?? {})).not.toContain('nickname');
  });
});

describe('The bottle name is BOUNDED', () => {
  it('rejects a name longer than 60 characters', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          {
            ...line(String(productId), '10ml', 1),
            atomizerNickname: 'a'.repeat(61),
          },
        ],
      })
      .expect(400);

    expect(res.body.message).toBeTruthy();
    expect(await Order.countDocuments()).toBe(0);
  });

  it('accepts a name of exactly 60 characters', async () => {
    const name = 'b'.repeat(60);
    await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          { ...line(String(productId), '10ml', 1), atomizerNickname: name },
        ],
      })
      .expect(201);

    const item = await storedLine();
    expect(item.atomizer?.nickname).toBe(name);
  });
});

describe('The admin reads the bottle name off the order', () => {
  it('the order the admin fetches carries the nickname', async () => {
    const created = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          {
            ...line(String(productId), '10ml', 1),
            atomizerNickname: 'Rahim’s Hawas',
          },
        ],
      })
      .expect(201);

    const orderId = created.body.data.id;

    /* The admin order detail reads the order by its id. The nickname
     * rides on the same snapshot as the bottle's name and price. */
    const res = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    expect(res.body.data.items[0].atomizer.nickname).toBe('Rahim’s Hawas');
  });
});

describe('The bottle name is printed on the INVOICE', () => {
  it('the PDF shows the name the customer gave the bottle', async () => {
    const created = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          {
            ...line(String(productId), '10ml', 1),
            atomizerNickname: "Rahim's Hawas",
          },
        ],
      })
      .expect(201);

    const orderId = created.body.data.id;

    /* A guest order carries a public token, and the by-number invoice
     * route deliberately refuses to serve an order that has one (the
     * order number is sequential, so it would be an enumeration hole).
     * The token route is the storefront's real path. */
    const adminView = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const token = adminView.body.data.publicToken;
    expect(token).toBeTruthy();

    const res = await request(app)
      .get(`/api/public/orders/track/${token}/invoice`)
      .expect(200);

    expect(res.headers['content-type']).toContain('application/pdf');
    /* pdfkit compresses the page content, so the name has to be read out
     * of the DECODED content stream. The name uses a plain ASCII
     * apostrophe because pdfkit's WinAnsi encoding splits a typographic
     * one into a separate glyph run, which the extractor cannot read
     * back as one word. */
    const text = extractPdfText(res.body as Buffer);
    expect(text).toContain('Bottle:');
    expect(text).toContain("Rahim's Hawas");
  });
});
