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
  type TaxonomyFixture,
} from './harness';
import { Atomizer } from '../modules/atomizer/atomizer.model';
import { Order } from '../modules/order/order.model';
import { Coupon } from '../modules/coupon/coupon.model';
import { resetRateLimitBuckets } from '../middleware/rateLimiter';
import {
  atomizerSizeInMl,
  findCompatibleAtomizerSize,
  isAtomizerCompatible,
} from '../modules/atomizer/atomizerCompatibility';

/**
 * THE ATOMIZER IS REQUIRED, PRICED, AND CHECKED FOR COMPATIBILITY.
 * ==============================================================
 *
 * Three separate guarantees, each of which the storefront depends on:
 *
 *   1. A bottle is REQUIRED. An order line with no atomizer is
 *      rejected — a decant with nowhere to go is not a product.
 *
 *   2. The bottle must FIT. A 10ml bottle cannot hold a 30ml decant,
 *      so an incompatible bottle is rejected by name.
 *
 *   3. The bottle is CHARGED. The add-on price comes from the
 *      DATABASE, never from the request — a customer cannot buy a
 *      bottle for ৳0 by sending a different number.
 *
 * And the order RECORD freezes the bottle and the price paid, so an
 * admin changing the atomizer's price later cannot rewrite the terms
 * of an order that has already been placed.
 */

let app: Application;
let tax: TaxonomyFixture;
let productId: mongoose.Types.ObjectId;
let universalAtomizerId: string;
let tenMlOnlyAtomizerId: string;
const ADDITIONAL_PRICE = 30;

beforeAll(async () => {
  await connectTestDb();
  app = createApp();
});

afterAll(async () => {
  await disconnectTestDb();
});

beforeEach(async () => {
  await clearTestDb();
  /* The order endpoint is rate-limited per IP, and this file places more
   * than ten orders. Without this the later tests get a 429 instead of
   * the status they are asserting. */
  resetRateLimitBuckets();
  tax = await seedTaxonomy();
  const atoms = await seedAtomizers();
  universalAtomizerId = String(atoms.universal);
  tenMlOnlyAtomizerId = String(atoms.tenMlOnly);

  const ids = await seedProducts(tax, [
    { name: 'Sauvage', brand: tax.brands.Dior, prices: [500] },
  ]);
  productId = ids.Sauvage;

  await seedInventory([
    { product: productId, productName: 'Sauvage', remainingMl: 200 },
  ]);
});

/**
 * The order body the storefront sends for a one-line bag.
 *
 * A GUEST order — the storefront's own checkout sends `guestInfo` plus a
 * `shippingAddress` — so no account has to be created for these tests.
 */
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

describe('The millilitre normaliser', () => {
  it('reads the BARE form the database actually stores', () => {
    /* The live database stores "10", not "10ml". A string comparison
     * would match nothing at all. */
    expect(atomizerSizeInMl('10')).toBe(10);
    expect(atomizerSizeInMl('30')).toBe(30);
  });

  it('reads the suffixed form the products use', () => {
    expect(atomizerSizeInMl('10ml')).toBe(10);
    expect(atomizerSizeInMl('30ml')).toBe(30);
  });

  it('ignores case and stray whitespace', () => {
    expect(atomizerSizeInMl('10ML')).toBe(10);
    expect(atomizerSizeInMl('  10 ml ')).toBe(10);
  });

  it('returns 0 for anything it cannot read', () => {
    expect(atomizerSizeInMl('')).toBe(0);
    expect(atomizerSizeInMl(null)).toBe(0);
    expect(atomizerSizeInMl(undefined)).toBe(0);
    expect(atomizerSizeInMl('large')).toBe(0);
  });
});

describe('Compatibility resolution', () => {
  it('matches a bare "10" bottle against a "10ml" product size', () => {
    const match = findCompatibleAtomizerSize(
      [{ size: '10', additionalPrice: 45 }],
      '10ml'
    );
    expect(match).not.toBeNull();
    expect(match?.additionalPrice).toBe(45);
  });

  it('does NOT match a 10ml bottle against a 30ml product size', () => {
    expect(
      isAtomizerCompatible([{ size: '10', additionalPrice: 45 }], '30ml')
    ).toBe(false);
  });

  it('does NOT match on a plain string comparison', () => {
    /* The whole reason the normaliser exists. */
    expect(
      findCompatibleAtomizerSize([{ size: '10', additionalPrice: 5 }], '10ml')
    ).not.toBeNull();
    expect(
      [{ size: '10', additionalPrice: 5 }].some((s) => s.size === '10ml')
    ).toBe(false);
  });

  it('returns null for an empty size list', () => {
    expect(findCompatibleAtomizerSize([], '10ml')).toBeNull();
    expect(findCompatibleAtomizerSize(undefined, '10ml')).toBeNull();
  });
});

describe('POST /api/orders — the bottle is required', () => {
  it('rejects a line with NO atomizer', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          { product: String(productId), size: '10ml', quantity: 1 },
        ],
      })
      .expect(400);

    expect(res.body.message).toMatch(/bottle/i);
    expect(res.body.message).toContain('Sauvage');
  });

  it('rejects a bottle that does not come in the line size', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [line(String(productId), '30ml', 1, tenMlOnlyAtomizerId)],
      })
      .expect(400);

    expect(res.body.message).toMatch(/not available for/i);
  });

  it('rejects a bottle that no longer exists', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          line(
            String(productId),
            '10ml',
            1,
            String(new mongoose.Types.ObjectId())
          ),
        ],
      })
      .expect(400);

    expect(res.body.message).toMatch(/no longer available/i);
  });

  it('rejects a bottle that has been deactivated', async () => {
    await Atomizer.updateOne(
      { _id: universalAtomizerId },
      { $set: { isActive: false } }
    );

    const res = await request(app)
      .post('/api/orders')
      .send(orderBody())
      .expect(400);

    expect(res.body.message).toMatch(/no longer available/i);
  });
});

describe('POST /api/orders — the bottle is priced from the DATABASE', () => {
  it('adds the bottle surcharge to the line price', async () => {
    const res = await request(app).post('/api/orders').send(orderBody()).expect(201);

    const data = res.body.data;
    /* 500 (fragrance) + 30 (bottle) = 530. */
    expect(data.subtotal).toBe(530);
    expect(data.items[0].unitPrice).toBe(530);
    expect(data.items[0].totalPrice).toBe(530);
  });

  it('multiplies the surcharge by the quantity', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [line(String(productId), '10ml', 2)],
      })
      .expect(201);

    /* (500 + 30) × 2 = 1,060. */
    expect(res.body.data.subtotal).toBe(1060);
    expect(res.body.data.items[0].unitPrice).toBe(530);
    expect(res.body.data.items[0].totalPrice).toBe(1060);
  });

  it('REJECTS a client that tries to name its own price', async () => {
    /* The line schema is `.strict()`, so a client cannot even send a
     * price — it is rejected before the service is reached. That is the
     * strongest form of "never trust the frontend price": there is no
     * field for it to lie in. */
    const res = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [
          {
            ...line(String(productId), '10ml', 1),
            additionalPrice: 0,
            atomizerPrice: 0,
            price: 0,
          },
        ],
      })
      .expect(400);

    expect(res.body.message).toBeTruthy();
    expect(await Order.countDocuments()).toBe(0);
  });

  it('charges the size-specific price for the matched size', async () => {
    /* A bottle whose 10ml price differs from its 30ml price must be
     * charged the price of the size actually being bought. */
    const mixed = await Atomizer.create({
      name: 'Mixed Price Atomizer',
      slug: 'mixed-price-atomizer',
      image: 'https://img.test/mixed.png',
      imageFileId: 'file_mixed',
      sizes: [
        { size: '10', additionalPrice: 10 },
        { size: '30', additionalPrice: 100 },
      ],
      isActive: true,
    });

    const res = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [line(String(productId), '30ml', 1, String(mixed._id))],
      })
      .expect(201);

    /* 500 + 100 (the 30ml price), not 500 + 10. */
    expect(res.body.data.subtotal).toBe(600);
  });
});

describe('The order record freezes the bottle and its price', () => {
  it('stores the atomizer snapshot on the line', async () => {
    await request(app).post('/api/orders').send(orderBody()).expect(201);

    const order = await Order.findOne().lean().exec();
    const item = order?.items?.[0] as unknown as {
      atomizer?: {
        name: string;
        size: string;
        additionalPrice: number;
      };
    };

    expect(item.atomizer).toBeTruthy();
    expect(item.atomizer?.name).toBe('Test Universal Atomizer');
    expect(item.atomizer?.additionalPrice).toBe(ADDITIONAL_PRICE);
  });

  it('keeps the charged price even after the admin changes the bottle price', async () => {
    await request(app).post('/api/orders').send(orderBody()).expect(201);

    /* The admin re-prices the bottle. The order that already exists must
     * not be rewritten by that edit. */
    await Atomizer.updateOne(
      { _id: universalAtomizerId },
      { $set: { 'sizes.0.additionalPrice': 500 } }
    );

    const order = await Order.findOne().lean().exec();
    const item = order?.items?.[0] as unknown as {
      atomizer?: { additionalPrice: number };
      unitPrice: number;
    };

    expect(item.atomizer?.additionalPrice).toBe(ADDITIONAL_PRICE);
    expect(item.unitPrice).toBe(530);
  });
});

describe('Voucher discounts are computed on the SUBTOTAL INCLUDING the bottle', () => {
  it('applies the discount to the bottle-inclusive subtotal', async () => {
    await Coupon.create({
      code: 'TENPCT',
      type: 'percentage',
      value: 10,
      minPurchase: 0,
      usageLimit: 10,
      usedCount: 0,
      isActive: true,
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const res = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        items: [line(String(productId), '10ml', 2)],
        couponCode: 'TENPCT',
      })
      .expect(201);

    const data = res.body.data;
    /* 1,060 (including 2 × 30 of bottles) − 10% = 954. */
    expect(data.subtotal).toBe(1060);
    expect(data.discount).toBe(106);
    expect(data.total).toBe(data.subtotal - data.discount + data.shippingCharge);
  });

  it('rejects an invalid coupon instead of creating a full-price order', async () => {
    /* The original bug: an invalid code was silently SKIPPED and the
     * order was created at full price with the bogus code on it. */
    const res = await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'TOTALLY-BOGUS' })
      .expect(400);

    expect(res.body.message).toMatch(/coupon/i);
    expect(await Order.countDocuments()).toBe(0);
  });
});

describe('POST /api/public/order-preview/calculate — the bottle is priced here too', () => {
  it('includes the bottle surcharge in the preview subtotal', async () => {
    const res = await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [line(String(productId), '10ml', 1)],
        shippingZone: 'inside-ctg',
      })
      .expect(200);

    expect(res.body.data.subtotal).toBe(530);
  });

  it('rejects a preview with an incompatible bottle', async () => {
    await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [line(String(productId), '30ml', 1, tenMlOnlyAtomizerId)],
        shippingZone: 'inside-ctg',
      })
      .expect(400);
  });

  it('rejects a preview with no bottle at all', async () => {
    await request(app)
      .post('/api/public/order-preview/calculate')
      .send({
        items: [
          { product: String(productId), size: '10ml', quantity: 1 },
        ],
        shippingZone: 'inside-ctg',
      })
      .expect(400);
  });
});
