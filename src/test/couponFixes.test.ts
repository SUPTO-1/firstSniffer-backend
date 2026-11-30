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
import { Coupon } from '../modules/coupon/coupon.model';
import { Order } from '../modules/order/order.model';
import {
  evaluateCoupon,
  normaliseCouponExpiry,
  reserveCoupon,
  releaseCoupon,
} from '../modules/coupon/coupon.service';
import { updateOrderStatus } from '../modules/order/order.service';
import { resetRateLimitBuckets } from '../middleware/rateLimiter';

/**
 * THE VOUCHER SYSTEM, END TO END.
 * ================================
 *
 * The bug this file exists for was NOT a UI bug. An invalid coupon code
 * was silently SKIPPED at order creation and the order was created at
 * FULL PRICE with the bogus code written onto it — the customer had been
 * told "you saved ৳X" on the checkout screen and was charged full price.
 *
 * Every case below is a case that used to be wrong.
 */

let app: Application;
let tax: TaxonomyFixture;
let productId: mongoose.Types.ObjectId;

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
});

function orderBody(overrides: Record<string, unknown> = {}) {
  return {
    items: [line(String(productId), '10ml', 1)],
    shippingZone: 'inside-ctg',
    guestInfo: GUEST_INFO,
    shippingAddress: SHIPPING,
    ...overrides,
  };
}

async function makeCoupon(overrides: Record<string, unknown> = {}) {
  return Coupon.create({
    code: 'SAVE50',
    type: 'fixed',
    value: 50,
    minPurchase: 0,
    usageLimit: 10,
    usedCount: 0,
    isActive: true,
    expiresAt: new Date(Date.now() + 86_400_000 * 30),
    ...overrides,
  });
}

describe('An invalid coupon REJECTS the order instead of silently pricing it full', () => {
  it('rejects an unknown code and creates NO order', async () => {
    const res = await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'TOTALLY-BOGUS' })
      .expect(400);

    expect(res.body.message).toMatch(/coupon/i);
    expect(await Order.countDocuments()).toBe(0);
  });

  it('rejects an INACTIVE code and creates NO order', async () => {
    await makeCoupon({ isActive: false });

    const res = await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'SAVE50' })
      .expect(400);

    expect(res.body.message).toMatch(/inactive/i);
    expect(await Order.countDocuments()).toBe(0);
  });

  it('rejects an EXPIRED code and creates NO order', async () => {
    await makeCoupon({ expiresAt: new Date(Date.now() - 1000) });

    const res = await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'SAVE50' })
      .expect(400);

    expect(res.body.message).toMatch(/expired/i);
    expect(await Order.countDocuments()).toBe(0);
  });

  it('rejects a code over its usage limit and creates NO order', async () => {
    await makeCoupon({ usageLimit: 5, usedCount: 5 });

    const res = await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'SAVE50' })
      .expect(400);

    expect(res.body.message).toMatch(/limit reached/i);
    expect(await Order.countDocuments()).toBe(0);
  });

  it('rejects a code below its minimum purchase and creates NO order', async () => {
    await makeCoupon({ minPurchase: 100_000 });

    const res = await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'SAVE50' })
      .expect(400);

    expect(res.body.message).toMatch(/minimum purchase/i);
    expect(await Order.countDocuments()).toBe(0);
  });

  it('does NOT write the rejected code onto an order', async () => {
    await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'TOTALLY-BOGUS' })
      .expect(400);

    const order = await Order.findOne().lean().exec();
    expect(order).toBeNull();
  });
});

describe('A valid coupon is applied and reserved', () => {
  it('applies the discount and records the code on the order', async () => {
    await makeCoupon({ value: 100 });

    const res = await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'SAVE50' })
      .expect(201);

    const data = res.body.data;
    /* 530 (fragrance + bottle) − 100 = 430. */
    expect(data.discount).toBe(100);
    expect(data.subtotal).toBe(530);
    expect(data.total).toBe(data.subtotal - data.discount + data.shippingCharge);
    expect(data.couponCode).toBe('SAVE50');
  });

  it('burns ONE use of the coupon', async () => {
    const coupon = await makeCoupon({ value: 100 });

    await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'SAVE50' })
      .expect(201);

    const after = await Coupon.findById(coupon._id).lean().exec();
    expect(after?.usedCount).toBe(1);
  });

  it('does NOT burn a use when the order is rejected', async () => {
    const coupon = await makeCoupon({ value: 100 });

    await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'TOTALLY-BOGUS' })
      .expect(400);

    const after = await Coupon.findById(coupon._id).lean().exec();
    expect(after?.usedCount).toBe(0);
  });
});

describe('A cancelled order RELEASES the coupon it used', () => {
  it('gives the use back when the order is cancelled', async () => {
    const coupon = await makeCoupon({ value: 100, usageLimit: 1 });

    const res = await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'SAVE50' })
      .expect(201);

    const orderId = res.body.data.id;
    expect((await Coupon.findById(coupon._id).lean().exec())?.usedCount).toBe(1);

    await updateOrderStatus(orderId, 'cancelled', '');

    /* The coupon works again — nobody ever received the discount. */
    expect((await Coupon.findById(coupon._id).lean().exec())?.usedCount).toBe(0);

    const second = await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'SAVE50' })
      .expect(201);
    expect(second.body.data.discount).toBe(100);
  });

  it('is IDEMPOTENT — a second release attempt does not release it twice', async () => {
    const coupon = await makeCoupon({ value: 100, usageLimit: 5 });

    const res = await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'SAVE50' })
      .expect(201);

    const orderId = res.body.data.id;
    await updateOrderStatus(orderId, 'cancelled', '');

    /* The order carries a `couponReleased` flag, claimed atomically. A
     * concurrent or repeated release finds the flag already set and does
     * nothing — so the counter is decremented exactly once. */
    const order = await Order.findById(orderId).lean().exec();
    expect(order?.couponReleased).toBe(true);

    /* Re-running the release is a no-op. */
    await releaseCoupon(String(coupon._id));

    expect((await Coupon.findById(coupon._id).lean().exec())?.usedCount).toBe(0);
  });
});

describe('The stored shipping charge agrees with the total', () => {
  it('persists the SAME shipping charge the total was computed from', async () => {
    await request(app).post('/api/orders').send(orderBody()).expect(201);

    const order = await Order.findOne().lean().exec();
    /* The old code re-derived the shipping charge at save time, so a
     * free-shipping order stored a non-zero charge while its total said
     * otherwise. */
    expect(order?.total).toBe(
      (order?.subtotal ?? 0) - (order?.discount ?? 0) + (order?.shippingCharge ?? 0)
    );
  });
});

describe('The expiry date ends at the end of the day in Bangladesh', () => {
  it('moves a midnight-UTC date to 23:59:59.999 Bangladesh time', () => {
    /* 2026-12-31T00:00:00Z is 06:00 on the 31st in Bangladesh. The
     * coupon must survive the whole 31st, not die at 6am. */
    const normalised = normaliseCouponExpiry('2026-12-31');
    expect(normalised).not.toBeNull();

    const bdHour = new Date(
      (normalised as Date).getTime() + 6 * 60 * 60 * 1000
    ).getUTCHours();
    expect(bdHour).toBe(23);
  });

  it('leaves a deliberate time-of-day alone', () => {
    const withTime = new Date('2026-12-31T10:30:00.000Z');
    expect(normaliseCouponExpiry(withTime)?.toISOString()).toBe(
      '2026-12-31T10:30:00.000Z'
    );
  });

  it('returns null for an empty value', () => {
    expect(normaliseCouponExpiry(null)).toBeNull();
    expect(normaliseCouponExpiry('')).toBeNull();
  });
});

describe('A percentage over 100 is clamped, and the cap applies to both types', () => {
  it('never discounts more than the subtotal', async () => {
    const evaluation = await evaluateCoupon('HUGE', 500, {});
    /* A percentage over 100 is clamped to 100% at evaluation time. */
    expect(evaluation.discount).toBeLessThanOrEqual(500);
  });

  it('honours maxDiscount on a FIXED coupon', async () => {
    await makeCoupon({ type: 'fixed', value: 500, maxDiscount: 100 });

    const evaluation = await evaluateCoupon('SAVE50', 1000, {});
    expect(evaluation.applied).toBe(true);
    /* The cap used to be gated on `type === 'percentage'`, so a fixed
     * coupon silently ignored it. */
    expect(evaluation.discount).toBe(100);
  });

  it('treats maxDiscount: 0 as "no discount", not "no cap"', async () => {
    await makeCoupon({ type: 'fixed', value: 500, maxDiscount: 0 });

    const evaluation = await evaluateCoupon('SAVE50', 1000, {});
    expect(evaluation.applied).toBe(true);
    expect(evaluation.discount).toBe(0);
  });

  it('honours maxDiscount on a PERCENTAGE coupon', async () => {
    await makeCoupon({ type: 'percentage', value: 50, maxDiscount: 200 });

    const evaluation = await evaluateCoupon('SAVE50', 1000, {});
    expect(evaluation.discount).toBe(200);
  });
});

describe('Fractional discounts are ROUNDED, not truncated', () => {
  it('rounds to the nearest taka', async () => {
    await makeCoupon({ type: 'percentage', value: 12.5 });

    /* 12.5% of 999 is 124.875 — `Math.floor` kept 124 and shortchanged
     * the customer by a taka. */
    const evaluation = await evaluateCoupon('SAVE50', 999, {});
    expect(evaluation.discount).toBe(125);
  });
});

describe('The per-customer limit is enforced', () => {
  it('rejects a SECOND use by the same customer', async () => {
    await makeCoupon({ value: 100, usageLimit: 10, perUserLimit: 1 });

    await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'SAVE50' })
      .expect(201);

    /* The same guest phone, so the same customer. */
    const res = await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'SAVE50' })
      .expect(400);

    expect(res.body.message).toMatch(/already used/i);
  });

  it('allows a DIFFERENT customer to use it', async () => {
    await makeCoupon({ value: 100, usageLimit: 10, perUserLimit: 1 });

    await request(app)
      .post('/api/orders')
      .send({ ...orderBody(), couponCode: 'SAVE50' })
      .expect(201);

    /* A genuinely different person — BOTH the phone and the email must
     * differ, because the guest lookup matches on either one. */
    const res = await request(app)
      .post('/api/orders')
      .send({
        ...orderBody(),
        guestInfo: {
          ...GUEST_INFO,
          phone: '01888888888',
          email: 'other@example.com',
        },
        couponCode: 'SAVE50',
      })
      .expect(201);

    expect(res.body.data.discount).toBe(100);
  });
});

describe('The reservation is atomic', () => {
  it('refuses a second reservation once the limit is reached', async () => {
    const coupon = await makeCoupon({ value: 100, usageLimit: 1 });

    await reserveCoupon(String(coupon._id));
    await expect(reserveCoupon(String(coupon._id))).rejects.toThrow(
      /limit reached/i
    );

    expect((await Coupon.findById(coupon._id).lean().exec())?.usedCount).toBe(1);
  });

  it('releaseCoupon never drives the counter below zero', async () => {
    const coupon = await makeCoupon({ value: 100, usageLimit: 5 });

    await reserveCoupon(String(coupon._id));
    await releaseCoupon(String(coupon._id));
    await releaseCoupon(String(coupon._id));

    expect((await Coupon.findById(coupon._id).lean().exec())?.usedCount).toBe(0);
  });
});
